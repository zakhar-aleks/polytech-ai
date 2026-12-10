"""Ingest the knowledge base into a vector index."""
from __future__ import annotations

import glob
import os

from .chunking import parse_frontmatter, chunk_document
from .embed import make_embedder
from .store import VectorStore
from .text import terms, bigrams

DEFAULT_KB_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "knowledge-base")
DEFAULT_INDEX = os.path.join(os.path.dirname(__file__), "..", "index", "polytech-index.json")


def build_index(kb_dir: str | None = None, index_path: str | None = None,
                backend: str = "auto", model: str = "",
                max_chars: int = 1200, overlap_chars: int = 220,
                verbose: bool = True) -> VectorStore:
    kb_dir = os.path.abspath(kb_dir or DEFAULT_KB_DIR)
    index_path = os.path.abspath(index_path or DEFAULT_INDEX)

    files = sorted(glob.glob(os.path.join(kb_dir, "*.md")))
    if not files:
        raise FileNotFoundError(f"No markdown files in knowledge base: {kb_dir}")

    docs = []
    for path in files:
        with open(path, encoding="utf-8") as f:
            raw = f.read()
        docs.append(parse_frontmatter(raw, os.path.basename(path)))

    all_chunks = []
    for doc in docs:
        all_chunks.extend(chunk_document(doc, max_chars=max_chars, overlap_chars=overlap_chars))
    if verbose:
        print(f"[ingest] {len(docs)} docs -> {len(all_chunks)} chunks from {kb_dir}")

    store = VectorStore()
    store.meta = {
        "kb_dir": kb_dir,
        "n_source_docs": len(docs),
        "backend": backend,
        "model": model,
    }
    store.chunks = [
        {
            "chunk_id": c.chunk_id,
            "doc_id": c.doc_id,
            "title": c.title,
            "lang": c.lang,
            "topics": c.topics,
            "sources": c.sources,
            "heading": c.heading,
            "text": c.text,
            "has_table": c.has_table,
            "extractor": c.extractor,
            "quality": c.quality,
            "page": c.page,
            "updated": c.updated,
        }
        for c in all_chunks
    ]
    store.finalize_bm25()

    # embeddings
    embedder, kind = make_embedder(backend=backend, model=model,
                                    idf=store.idf_map(), n_docs=store.n_docs)
    store.vector_kind = kind
    store.meta["backend"] = getattr(embedder, "__class__").__name__
    for ch in store.chunks:
        vec = embedder.embed(ch["text"])
        if kind == "sparse":
            store.vectors[ch["chunk_id"]] = {str(h): v for h, v in vec.items()}
        else:
            store.vectors[ch["chunk_id"]] = vec
    if verbose:
        print(f"[ingest] embeddings: {store.meta['backend']} ({kind}), dim={len(next(iter(store.vectors.values())))}")

    store.save(index_path)
    if verbose:
        print(f"[ingest] index saved -> {index_path}")
    return store


if __name__ == "__main__":
    build_index()
