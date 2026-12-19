"""Real Jira candidate retrieval and two-model reranking at 100k scale."""
import argparse
import hashlib
import json
import os
import random
import re
import subprocess
import time
import uuid
import unicodedata
from collections import defaultdict, Counter
from datetime import datetime, timezone

from compare import ROOT, load_data, measures, rank, reciprocal_fusion, timing, TextEmbedding, np, CountVectorizer, TfidfTransformer
import pyarrow.parquet as pq

PROJECTS = ("cassandra", "hadoop", "hbase", "spark")
MODELS = {
    "bge": "BAAI/bge-small-en-v1.5",
    "minilm": "sentence-transformers/all-MiniLM-L6-v2",
}
SOURCE = ["https://github.com/av9ash/gitbugs", "https://huggingface.co/datasets/hankzhwang/issues"]
METHODS = ("full_tfidf", "jql_tfidf", "jql_bge", "jql_minilm", "jql_tfidf_bge", "jql_tfidf_minilm")


def parse_date(value):
    return datetime.fromisoformat(value).astimezone(timezone.utc).replace(tzinfo=None) if value else None


def read_background():
    rows = []
    for path in sorted((ROOT / "data").glob("mongodb-*.parquet")):
        source = pq.ParquetFile(path)
        for batch in source.iter_batches(batch_size=2048, columns=["number", "title", "body", "state", "created_at", "updated_at", "closed_at"]):
            for row in batch.to_pylist():
                if not row["created_at"]:
                    continue
                # The snapshot lacks resolution dates on most rows. Last update is a
                # conservative availability bound for a currently closed work item.
                resolved = parse_date(row["closed_at"] or row["updated_at"]) if row["state"] == "closed" else None
                rows.append({
                    "key": ("mongodb", str(row["number"])), "created": parse_date(row["created_at"]),
                    "resolved": resolved, "status": "Closed" if resolved else "Open",
                    "text": ((row["title"] or "") + "\n" + (row["body"] or ""))[:1800],
                })
    return list({row["key"]: row for row in rows}.values())


def production_terms(queries):
    # Call the real app's term extractor without changing any production source.
    script = """
import { extractSearchTerms } from './src/domain.ts';
let input = '';
for await (const chunk of process.stdin) input += chunk;
const texts = JSON.parse(input);
console.log(JSON.stringify(texts.map(text => {
  let [summary, ...description] = text.split('\\n');
  return extractSearchTerms({fields:{summary,description:{type:'text',text:description.join('\\n')},labels:[]}},10);
})));
"""
    result = subprocess.run(["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning",
                             "--input-type=module", "-e", script], cwd=ROOT.parent.parent,
                            input=json.dumps([query["text"] for query in queries]), text=True,
                            check=True, capture_output=True)
    return json.loads(result.stdout)


def encode(model_name, docs, threads, cache_key):
    from time import perf_counter
    model = TextEmbedding(model_name=model_name, cache_dir=str(ROOT / "model-cache"), threads=threads)
    list(model.embed(["warm up"], batch_size=1))
    path = ROOT / "model-cache" / f"large-{cache_key}-{model_name.rsplit('/',1)[1]}.npz"
    if path.exists():
        with np.load(path) as saved:
            return model, saved["vectors"], float(saved["seconds"]), True
    start = perf_counter()
    chunks = []
    for offset in range(0, len(docs), 256):
        chunks.extend(model.embed(docs[offset:offset + 256], batch_size=32))
        if offset % 1024 == 0:
            print(f"{model_name}: {min(offset + 256, len(docs)):,}/{len(docs):,} encoded", flush=True)
    vectors = np.asarray(chunks, dtype=np.float32)
    vectors /= np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-12)
    elapsed = perf_counter() - start
    np.savez(path, vectors=vectors, seconds=elapsed)
    return model, vectors, elapsed, False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tickets", type=int, default=100000)
    parser.add_argument("--queries", type=int, default=0, help="0 uses all eligible duplicate queries")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--text-chars", type=int, default=768)
    args = parser.parse_args()
    tickets, links, test_links, hashes, exclusions = load_data(PROJECTS)
    background = read_background()
    wanted = args.tickets - len(tickets)
    if wanted < 0 or wanted > len(background):
        raise ValueError(f"tickets must be between {len(tickets)} and {len(tickets)+len(background)}")
    selected = random.Random(42).sample(sorted(background, key=lambda row: row["key"]), wanted)
    tickets.update({row["key"]: row for row in selected})
    corpus = sorted(tickets.values(), key=lambda row: (row["created"], row["key"]), reverse=True)
    keys = [row["key"] for row in corpus]
    positions = {key: index for index, key in enumerate(keys)}
    created = np.array([np.datetime64(row["created"], "us") for row in corpus])
    resolved = np.array([np.datetime64(row["resolved"], "us") if row["resolved"] and row["status"] in ("Resolved", "Closed")
                         else np.datetime64("NaT", "us") for row in corpus])
    texts = [row["text"][:args.text_chars] for row in corpus]
    query_rows = []
    for key, targets in sorted(links.items()):
        q = tickets[key]
        date = np.datetime64(q["created"], "us")
        eligible = (created < date) & (resolved <= date)
        expected = {target for target in targets if eligible[positions[target]]}
        if expected:
            query_rows.append({"query": q, "eligible": np.flatnonzero(eligible), "expected": expected,
                               "heldout": bool(expected & test_links[key])})
    if args.queries:
        query_rows = random.Random(42).sample(query_rows, min(args.queries, len(query_rows)))
    if not query_rows:
        raise RuntimeError("No eligible queries")
    print(f"{len(corpus):,} Jira issues ({len(selected):,} unlabeled MongoDB background), {len(query_rows)} eligible duplicate queries", flush=True)
    terms = production_terms([row["query"] for row in query_rows])
    vocabulary = set(term for group in terms for term in group)
    postings = defaultdict(set)
    index_start = time.perf_counter()
    for i, doc in enumerate(corpus):
        for token in set(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", doc["text"]).lower(), flags=re.UNICODE)) & vocabulary:
            postings[token].add(i)
    jql_index_seconds = time.perf_counter() - index_start
    count_start = time.perf_counter()
    vectorizer = CountVectorizer(lowercase=True)
    counts = vectorizer.fit_transform(texts)
    count_index_seconds = time.perf_counter() - count_start
    union = set()
    results = []
    for index, (row, group) in enumerate(zip(query_rows, terms)):
        query = row["query"]
        expected = row["expected"]
        eligible = row["eligible"]
        query_counts = vectorizer.transform([query["text"][:args.text_chars]])
        # Match the production pair/broad budget. Sources have no reliable labels.
        start = time.perf_counter()
        allowed = set(eligible.tolist())
        candidates = set()
        for i in range(0, len(group)-1, 2):
            candidates.update(sorted(postings[group[i]] & postings[group[i+1]] & allowed)[:40])
        if group:
            candidates.update(sorted(set().union(*(postings[term] for term in group)) & allowed)[:60])
        candidate_array = np.array(sorted(candidates), dtype=int)
        jql_ms = (time.perf_counter() - start) * 1000
        union.update(candidates)
        result = {"query": "/".join(query["key"]), "expected": ["/".join(key) for key in sorted(expected)],
                  "heldout": row["heldout"], "candidate_count": len(candidates),
                  "eligible_count": len(eligible), "candidate_recall": len(expected & {keys[i] for i in candidates})/len(expected),
                  "jql_ms": jql_ms}
        for method, selection in (("full_tfidf", eligible), ("jql_tfidf", candidate_array)):
            start = time.perf_counter()
            if len(selection):
                transformer = TfidfTransformer(sublinear_tf=True)
                matrix = transformer.fit_transform(counts[selection])
                order = rank((matrix @ transformer.transform(query_counts).T).toarray().ravel())
            else:
                order = np.array([], dtype=int)
            elapsed = (time.perf_counter() - start) * 1000
            result[method] = {**measures(order, [keys[i] for i in selection], expected), "ranking_ms": elapsed}
            if method == "jql_tfidf":
                row["lexical_order"] = order
        row["candidates"] = candidate_array
        results.append(result)
        if (index+1)%20 == 0:
            print(f"Lexical and candidate retrieval {index+1}/{len(query_rows)}", flush=True)
    unique = sorted(union)
    print(f"Unique candidate documents across all queries: {len(unique):,}", flush=True)
    local_positions = {index: i for i,index in enumerate(unique)}
    candidate_texts = [texts[index] for index in unique]
    cache_key = hashlib.sha256(json.dumps(candidate_texts,ensure_ascii=False).encode()).hexdigest()[:16]
    encoding = {}
    for name, model_name in MODELS.items():
        model, vectors, seconds, cached = encode(model_name, candidate_texts, args.threads, cache_key)
        encoding[name] = {"seconds": seconds, "cache_hit": cached, "documents": len(unique), "model": model_name}
        for row, result in zip(query_rows, results):
            indices = row["candidates"]
            candidate_keys = [keys[i] for i in indices]
            start = time.perf_counter()
            query_vector = np.asarray(next(model.embed([row["query"]["text"][:args.text_chars]],batch_size=1)),dtype=np.float32)
            query_vector /= max(float(np.linalg.norm(query_vector)),1e-12)
            order = rank(vectors[[local_positions[i] for i in indices]] @ query_vector) if len(indices) else np.array([],dtype=int)
            embed_ms = (time.perf_counter()-start)*1000
            start = time.perf_counter()
            fused = reciprocal_fusion(row["lexical_order"],order)
            fusion_ms = (time.perf_counter()-start)*1000
            result["jql_"+name] = {**measures(order,candidate_keys,row["expected"]), "ranking_ms":embed_ms}
            result["jql_tfidf_"+name] = {**measures(fused,candidate_keys,row["expected"]),
                                        "ranking_ms":embed_ms+fusion_ms+result["jql_tfidf"]["ranking_ms"]}
        print(f"{name} evaluation completed",flush=True)
        del model, vectors

    def summaries(rows):
        return {method: {
            **{metric:float(np.mean([row[method][metric] for row in rows])) for metric in
               ("precision_at_5","recall_at_5","hit_at_5","mrr_at_5","ndcg_at_5")},
            "ranking_latency":timing([row[method]["ranking_ms"] for row in rows]),
            "total_local_latency":timing([row[method]["ranking_ms"]+(row["jql_ms"] if method.startswith("jql") else 0) for row in rows]),
        } for method in METHODS}
    for path in sorted((ROOT/"data").glob("mongodb-*.parquet")):
        hashes[path.name]=hashlib.file_digest(path.open("rb"),"sha256").hexdigest()
    heldout=[row for row in results if row["heldout"]]
    report = {"sources":SOURCE,"source_sha256":hashes,"corpus":len(corpus),"source_counts":dict(Counter(key[0] for key in keys)),
              "queries":len(results),"heldout_queries":len(heldout),"text_chars":args.text_chars,
              "candidate_recall":float(np.mean([r["candidate_recall"] for r in results])),
              "mean_candidates":float(np.mean([r["candidate_count"] for r in results])),
              "mean_eligible":float(np.mean([r["eligible_count"] for r in results])),
              "jql_index_seconds":jql_index_seconds,"count_index_seconds":count_index_seconds,"encoding":encoding,
              "all":summaries(results),"heldout":summaries(heldout) if heldout else {},
              "protocol":"Known GitBugs duplicate links oriented newer to older. MongoDB public Jira tickets are unlabeled background, deterministically sampled with seed 42; closed tickets use last update as a conservative availability bound when closure date is missing. GitBugs uses resolution timestamps recorded in CSV. All candidates must predate query and be resolved by query time. JQL simulation uses actual production term extraction and pair/broad budgets with exact word matches, no labels available. Both embeddings rerank identical candidate pool; only full TF-IDF scores complete eligible corpus. Index creation, encoding and local query latency measured separately; no Jira network. TF-IDF is standard text-only lexical cosine, hybrids use RRF k=60, no tuning. Some related reports may be unlabeled. Snapshot text may have been edited after creation.",
              "per_query":results}
    directory=ROOT/"reports"/(datetime.now(timezone.utc).strftime("%Y-%m-%dT%H-%M-%SZ")+"-large-"+uuid.uuid4().hex[:8])
    directory.mkdir(parents=True)
    (directory/"report.json").write_text(json.dumps(report,indent=2)+"\n")
    lines=["# Large real Jira retrieval and embedding benchmark","",
           f"Corpus: {report['corpus']:,}; queries: {report['queries']}; held-out subset: {report['heldout_queries']}.",
           f"Mean eligible corpus: {report['mean_eligible']:.1f}; mean candidates: {report['mean_candidates']:.1f}; candidate recall: {report['candidate_recall']:.2%}.","",
           report["protocol"],"",f"Candidate index build: {jql_index_seconds:.2f} s; lexical count index: {count_index_seconds:.2f} s.",""]
    for name, info in encoding.items():
        lines.append(f"- {name}: {info['documents']:,} unique candidate embeddings; build {info['seconds']:.2f} s; cache hit {info['cache_hit']}.")
    for title, metrics in [("All eligible queries",report["all"]),("Official test-link subset",report["heldout"])]:
        if not metrics: continue
        lines += ["",f"## {title}","","| Method | P@5 | R@5 | MRR@5 | nDCG@5 | P50 ranking ms | P95 total local ms |","|---|---:|---:|---:|---:|---:|---:|"]
        for method,item in metrics.items():
            lines.append(f"| {method} | {item['precision_at_5']:.2%} | {item['recall_at_5']:.2%} | {item['mrr_at_5']:.3f} | {item['ndcg_at_5']:.3f} | {item['ranking_latency']['p50_ms']:.2f} | {item['total_local_latency']['p95_ms']:.2f} |")
    (directory/"report.md").write_text("\n".join(lines)+"\n")
    print("\n".join(lines),flush=True)
    print("Reports:",directory,flush=True)


if __name__=="__main__":
    main()
