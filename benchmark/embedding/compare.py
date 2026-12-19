"""Offline text retrieval benchmark for public Jira duplicate reports."""
import argparse
import csv
import hashlib
import json
import os
import re
import sys
import time
import uuid
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
os.environ.setdefault("HF_HOME", str(ROOT / "model-cache" / "hf"))
os.environ.setdefault("OMP_NUM_THREADS", "4")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "4")

import numpy as np
from fastembed import TextEmbedding
from sklearn.feature_extraction.text import CountVectorizer, TfidfTransformer

csv.field_size_limit(sys.maxsize)
MODEL = "BAAI/bge-small-en-v1.5"
SOURCE = "https://github.com/av9ash/gitbugs"
PROJECTS = ("cassandra", "hadoop", "hbase")
METHODS = ("tfidf", "embedding", "hybrid")


def read_csv(path):
    with path.open(encoding="utf-8-sig", newline="") as handle:
        return list(csv.DictReader(handle))


def date(value):
    return datetime.strptime(value, "%d/%b/%y %H:%M") if value else None


def text(row):
    # Same input for all methods. Long stack traces are bounded before encoding.
    return (row["Summary"].strip() + "\n" + (row["Description"] or "").strip())[:1800]


def load_data(projects):
    tickets = {}
    links = defaultdict(set)
    test_links = defaultdict(set)
    hashes = {}
    exclusions = defaultdict(int)
    for project in projects:
        files = [ROOT / "data" / f"{project}_bugs{suffix}.csv" for suffix in ("", "-train", "-test")]
        for path in files:
            hashes[path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
        for row in read_csv(files[0]):
            key = (project, row["Issue id"])
            tickets[key] = {
                "key": key, "created": date(row["Created"]), "resolved": date(row["Resolved"]),
                "text": text(row), "status": row["Status"],
            }
        for file, heldout in zip(files[1:], (False, True)):
            for row in read_csv(file):
                for target in set(re.findall(r"\d+", row["Duplicate id"])):
                    keys = (project, row["Issue id"]), (project, target)
                    if any(key not in tickets for key in keys):
                        exclusions["missing_duplicate_endpoint"] += 1
                        continue
                    earlier, later = sorted(keys, key=lambda key: tickets[key]["created"])
                    if tickets[earlier]["created"] == tickets[later]["created"]:
                        exclusions["same_creation_time"] += 1
                        continue
                    links[later].add(earlier)
                    if heldout:
                        test_links[later].add(earlier)
    return tickets, links, test_links, hashes, dict(exclusions)


def percentile(values, p):
    return float(np.percentile(values, p))


def timing(values):
    return {"mean_ms": float(np.mean(values)), "p50_ms": percentile(values, 50), "p95_ms": percentile(values, 95)}


def rank(scores):
    return np.argsort(-scores, kind="stable")


def reciprocal_fusion(first, second):
    scores = np.zeros(len(first), dtype=np.float64)
    for order in (first, second):
        scores[order] += 1 / (60 + np.arange(1, len(order) + 1))
    return rank(scores)


def measures(order, candidate_keys, expected):
    keys = [candidate_keys[i] for i in order[:5]]
    relevant = [key in expected for key in keys]
    hits = sum(relevant)
    ideal = sum(1 / np.log2(index + 2) for index in range(min(5, len(expected))))
    return {
        "precision_at_5": hits / 5,
        "recall_at_5": hits / len(expected),
        "hit_at_5": float(bool(hits)),
        "mrr_at_5": next((1 / (i + 1) for i, hit in enumerate(relevant) if hit), 0),
        "ndcg_at_5": sum(1 / np.log2(i + 2) for i, hit in enumerate(relevant) if hit) / ideal,
        "returned": ["/".join(key) for key in keys],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--projects", nargs="+", choices=PROJECTS, default=list(PROJECTS))
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--max-queries", type=int, default=0, help="0 evaluates all eligible queries")
    args = parser.parse_args()
    tickets, links, test_links, hashes, exclusions = load_data(args.projects)
    # Only resolved reports that could be available to at least one historical query.
    corpus = sorted((ticket for ticket in tickets.values() if ticket["resolved"] and ticket["status"] == "Resolved"),
                    key=lambda ticket: ticket["key"])
    corpus_keys = [ticket["key"] for ticket in corpus]
    positions = {key: i for i, key in enumerate(corpus_keys)}
    query_rows = []
    for key, targets in sorted(links.items()):
        query = tickets[key]
        eligible = np.array([i for i, doc in enumerate(corpus)
                             if doc["created"] < query["created"] and doc["resolved"] <= query["created"]], dtype=int)
        eligible_keys = {corpus_keys[i] for i in eligible}
        expected = targets & eligible_keys
        if expected:
            query_rows.append((query, eligible, expected, bool(expected & test_links[key])))
        else:
            exclusions["queries_without_prior_resolved_duplicate"] = exclusions.get("queries_without_prior_resolved_duplicate", 0) + 1
    if args.max_queries:
        query_rows = query_rows[:args.max_queries]
    if not query_rows:
        raise RuntimeError("No eligible historical duplicate queries")
    print(f"{len(tickets):,} tickets; {len(corpus):,} resolved corpus documents; {len(query_rows)} eligible queries", flush=True)

    # The count vocabulary is built once; TF-IDF document frequencies are fitted
    # separately on the historical subset available at each query date.
    build_start = time.perf_counter()
    vectorizer = CountVectorizer(ngram_range=(1, 1), lowercase=True)
    counts = vectorizer.fit_transform([doc["text"] for doc in corpus])
    tfidf_index_seconds = time.perf_counter() - build_start

    model_start = time.perf_counter()
    model = TextEmbedding(model_name=MODEL, cache_dir=str(ROOT / "model-cache"), threads=args.threads)
    list(model.embed(["warm up"], batch_size=1))
    model_load_seconds = time.perf_counter() - model_start
    cache_key = hashlib.sha256(json.dumps({"hashes": hashes, "model": MODEL, "text_chars": 1800,
                                          "corpus": corpus_keys}, sort_keys=True).encode()).hexdigest()[:16]
    cache_file = ROOT / "model-cache" / f"corpus-{cache_key}.npz"
    if cache_file.exists():
        cached = np.load(cache_file)
        vectors = cached["vectors"]
        embedding_index_seconds = float(cached["build_seconds"])
        cache_hit = True
    else:
        build_start = time.perf_counter()
        chunks = []
        for start in range(0, len(corpus), 256):
            docs = corpus[start:start + 256]
            chunks.extend(model.embed([doc["text"] for doc in docs], batch_size=32))
            if start % 1024 == 0:
                print(f"Encoded {min(start + 256, len(corpus)):,}/{len(corpus):,} documents", flush=True)
        vectors = np.asarray(chunks, dtype=np.float32)
        vectors /= np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-12)
        embedding_index_seconds = time.perf_counter() - build_start
        np.savez(cache_file, vectors=vectors, build_seconds=embedding_index_seconds)
        cache_hit = False
    if vectors.shape[0] != len(corpus):
        raise RuntimeError("Embedding cache does not match corpus")
    print("Embedding index ready", flush=True)

    rows = []
    for index, (query, eligible, expected, heldout) in enumerate(query_rows):
        candidate_keys = [corpus_keys[i] for i in eligible]
        start = time.perf_counter()
        transformer = TfidfTransformer(sublinear_tf=True)
        tfidf_docs = transformer.fit_transform(counts[eligible])
        tfidf_build_ms = (time.perf_counter() - start) * 1000
        start = time.perf_counter()
        query_vector = transformer.transform(vectorizer.transform([query["text"]]))
        lexical_order = rank((tfidf_docs @ query_vector.T).toarray().ravel())
        tfidf_query_ms = (time.perf_counter() - start) * 1000

        start = time.perf_counter()
        vector = np.asarray(next(model.embed([query["text"]], batch_size=1)), dtype=np.float32)
        vector /= max(float(np.linalg.norm(vector)), 1e-12)
        embedding_order = rank(vectors[eligible] @ vector)
        embedding_query_ms = (time.perf_counter() - start) * 1000

        start = time.perf_counter()
        hybrid_order = reciprocal_fusion(lexical_order, embedding_order)
        fusion_ms = (time.perf_counter() - start) * 1000
        row = {"query": "/".join(query["key"]), "eligible_candidates": len(eligible), "heldout": heldout,
               "expected": ["/".join(key) for key in sorted(expected)], "tfidf_index_refresh_ms": tfidf_build_ms}
        for name, order, elapsed in (
            ("tfidf", lexical_order, tfidf_query_ms),
            ("embedding", embedding_order, embedding_query_ms),
            ("hybrid", hybrid_order, tfidf_query_ms + embedding_query_ms + fusion_ms),
        ):
            row[name] = {**measures(order, candidate_keys, expected), "query_ms": elapsed}
        rows.append(row)
        if (index + 1) % 20 == 0:
            print(f"Evaluated {index + 1}/{len(query_rows)} queries", flush=True)

    def aggregate(subset):
        result = {}
        for name in METHODS:
            result[name] = {metric: float(np.mean([row[name][metric] for row in subset]))
                            for metric in ("precision_at_5", "recall_at_5", "hit_at_5", "mrr_at_5", "ndcg_at_5")}
            result[name]["query_latency"] = timing([row[name]["query_ms"] for row in subset])
            result[name]["query_plus_tfidf_refresh_latency"] = timing([
                row[name]["query_ms"] + (row["tfidf_index_refresh_ms"] if name != "embedding" else 0)
                for row in subset])
        return result

    heldout_rows = [row for row in rows if row["heldout"]]
    report = {
        "source": SOURCE, "dataset_file_sha256": hashes, "projects": args.projects,
        "tickets": len(tickets), "resolved_corpus": len(corpus), "queries": len(rows),
        "heldout_queries": len(heldout_rows), "exclusions": exclusions, "model": MODEL,
        "protocol": "Direct known duplicate links, oriented newer to older. Only earlier reports resolved by query creation are eligible; no labels available. All three methods use the same text (1800 characters maximum) and eligible cross-project corpus. No training or tuning; heldout subgroup uses queries with at least one eligible official test link. TF-IDF unigrams with sublinear term frequency, cosine. BGE normalized embedding cosine. Hybrid reciprocal rank fusion k=60. Unlabeled related tickets may be scored as false positives.",
        "timing_scope": "Local CPU, cached model and document embeddings. Query latency includes query vectorization, scoring and sorting; hybrid sums both methods plus fusion. TF-IDF historical index is refreshed per query separately (to avoid future-document IDF), and also reported including refresh. Model download, Jira network and Forge are excluded.",
        "tfidf_count_index_seconds": tfidf_index_seconds, "embedding_index_seconds": embedding_index_seconds,
        "embedding_cache_hit": cache_hit, "model_load_and_warmup_seconds": model_load_seconds,
        "tfidf_index_refresh_latency": timing([row["tfidf_index_refresh_ms"] for row in rows]),
        "average_eligible_candidates": float(np.mean([row["eligible_candidates"] for row in rows])),
        "all_queries": aggregate(rows), "heldout": aggregate(heldout_rows) if heldout_rows else {},
        "per_query": rows,
    }
    run_id = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H-%M-%SZ") + "-" + uuid.uuid4().hex[:8]
    directory = ROOT / "reports" / run_id
    directory.mkdir(parents=True)
    (directory / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    lines = ["# Jira real-data embedding benchmark", "", f"Source: {SOURCE}",
             f"Tickets: {len(tickets):,}; resolved corpus: {len(corpus):,}; queries: {len(rows)}; held-out subset: {len(heldout_rows)}.",
             "", report["protocol"], "", report["timing_scope"], "",
             f"Embedding corpus build: {embedding_index_seconds:.2f} s; TF-IDF count index: {tfidf_index_seconds:.2f} s; model load/warmup: {model_load_seconds:.2f} s.",
             f"Average eligible documents per query: {report['average_eligible_candidates']:.1f}.", ""]
    for title, metrics in (("All eligible queries", report["all_queries"]), ("Official test-link query subset", report["heldout"])):
        if not metrics:
            continue
        lines += [f"## {title}", "", "| Method | Precision@5 | Recall@5 | Hit@5 | MRR@5 | nDCG@5 | P50 query ms | P95 query ms | P95 incl. TF-IDF refresh ms |",
                  "|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
        for name, item in metrics.items():
            lines.append(f"| {name} | {item['precision_at_5']:.2%} | {item['recall_at_5']:.2%} | {item['hit_at_5']:.2%} | {item['mrr_at_5']:.3f} | {item['ndcg_at_5']:.3f} | {item['query_latency']['p50_ms']:.2f} | {item['query_latency']['p95_ms']:.2f} | {item['query_plus_tfidf_refresh_latency']['p95_ms']:.2f} |")
        lines.append("")
    (directory / "report.md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines), flush=True)
    print("Reports saved:", directory, flush=True)


if __name__ == "__main__":
    main()
