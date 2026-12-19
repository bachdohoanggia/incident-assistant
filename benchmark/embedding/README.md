# Real Jira text retrieval benchmark

This standalone experiment compares TF-IDF, a local BGE embedding model, and reciprocal rank fusion of both. It does not modify or deploy the Forge app.

## Dataset

[GitBugs](https://github.com/av9ash/gitbugs/) (CC BY 4.0; cite Avinash Patil, *GitBugs: Bug Reports for Duplicate Detection, Retrieval Augmented Generation, Triage, and More*, 2025) supplies public Jira bug reports from Cassandra, Hadoop and HBase. These are real software bug reports, not necessarily JSM incidents. The original CSV files contain 12,518 reports and separate known duplicate links. There are no Jira labels in these CSV files.

Use the original duplicate links as binary relevance judgments. Orient each known link from the later-created ticket toward the earlier-created one. Include only candidates whose final status is Resolved and whose recorded resolution timestamp is at or before the query timestamp. Exclude queries with no eligible known duplicate and report those exclusions. All observed links can supply judgments because no model is trained or tuned; report the subset with at least one eligible official test link separately. Other genuinely relevant tickets may be unlabeled.

The benchmark uses the same eligible cross-project corpus and same first 1,800 characters of title and description for all three ranking methods. It compares conventional text-only TF-IDF with BGE-small-en-v1.5 (384 dimensions, local ONNX quantized model) and unweighted reciprocal rank fusion (k=60). It does not use the production label-aware score or the JQL shortlist.

## Reproduce

From this directory, use Python 3.11 or another compatible Python version:

```sh
python3.11 -m venv .venv
.venv/bin/pip install -r requirements.txt
mkdir -p data
for project in cassandra hadoop hbase; do
  for suffix in "" -train -test; do
    file="${project}_bugs${suffix}.csv"
    curl -fL "https://raw.githubusercontent.com/av9ash/gitbugs/main/$project/$file" -o "data/$file"
  done
done
.venv/bin/python -u compare.py
```

Optional smaller run: `.venv/bin/python compare.py --projects cassandra --max-queries 10`.

The first run downloads the model and embeds the resolved corpus. Later runs reuse vectors keyed by source file hashes, corpus IDs, model and input length. The report records the original embedding build duration, cache usage, model startup, TF-IDF count-index construction, per-query historical TF-IDF index refresh, and query latency (including query vectorization and ranking). The hybrid latency sums the individual query times and fusion time; it does not assume concurrent execution. Rankings are local and exclude Jira/Forge network time.

Each completed run writes a new timestamped `reports/<run>/report.md` and `report.json`. The JSON includes per-query ground truth, ranked IDs, timing and source file SHA-256 hashes. After a model and dataset are downloaded, no paid API is used.

## Larger 100,000-ticket experiment

```sh
.venv/bin/pip install pyarrow==26.0.1
for suffix in "" -train -test; do
  file="spark_bugs${suffix}.csv"
  curl -fL "https://raw.githubusercontent.com/av9ash/gitbugs/main/spark/$file" -o "data/$file"
done
for part in 00000 00001; do
  curl -fL "https://huggingface.co/datasets/hankzhwang/issues/resolve/main/issues/jira__mongodb__SERVER-$part-of-00002.parquet" -o "data/mongodb-$part.parquet"
done
.venv/bin/python -u compare_large.py --tickets 100000
```

The large test combines 32,793 actual GitBugs Jira bug reports (Cassandra, Hadoop, HBase, Spark) with a deterministic sample of real [MongoDB Jira snapshot](https://huggingface.co/datasets/hankzhwang/issues) work items to reach the requested corpus size. Duplicate judgments come only from GitBugs. MongoDB tickets are unlabeled distractors; a currently closed item with missing closure date is eligible only after its last recorded update. Thus this is cross-project duplicate retrieval, not a labeled MongoDB duplicate or production JSM incident benchmark. Text is limited to a common prefix (768 characters by default) when scoring, to keep CPU embedding costs practical.

Full TF-IDF is measured across the historical eligible corpus. The production term extraction is invoked read-only from TypeScript, and the pair and broad JQL candidate streams are simulated with exact normalized word matching and date ordering. Labels are unavailable, so that stream is skipped. The BGE-small and all-MiniLM-L6-v2 models encode the union of these shortlisted candidates and are compared with shortlist TF-IDF and two reciprocal rank fusion variants. This experiment does not build embeddings for every corpus ticket. It reports offline candidate encoding time, warm-cache local ranking time, local candidate selection time, candidate recall, and the official test-link subset. It excludes network and live Jira index behavior.

All eligible duplicate queries are evaluated by default; `--queries 25` selects a deterministic subset. Results are saved under a fresh timestamped `reports/` directory, and model vectors are cached for repeat experiments.
