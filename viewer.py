#!/usr/bin/env python3
"""promet トレースviewer

使い方:
    python3 viewer.py <trace.json> [--budget 6M] [--port 8765] [--rebuild] [--no-browser]
"""
import argparse
import os
import sys
import webbrowser

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import indexer  # noqa: E402
import loaders  # noqa: E402
import server  # noqa: E402

UNITS = {"K": 10**3, "M": 10**6, "G": 10**9, "KI": 2**10, "MI": 2**20, "GI": 2**30}


def parse_size(s):
    s = s.strip().upper().rstrip("B")
    for u in sorted(UNITS, key=len, reverse=True):
        if s.endswith(u):
            return int(float(s[: -len(u)]) * UNITS[u])
    return int(s)


def main():
    ap = argparse.ArgumentParser(description="promet トレースviewer")
    ap.add_argument("trace", help="トレースのJSONファイル")
    ap.add_argument("--src", action="append", default=[], metavar="DIR",
                    help="ソースコードのフォルダ（何度でも指定できる）。下にある .java をトレースのクラスと対応させる")
    ap.add_argument("--budget", help="容量 B（例: 6M, 500MB, 10MiB）。出力サイズ ≦ B を確認する。"
                                     "省略するとファイルの capacity を使う")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--cache-dir", default=os.path.join(os.path.expanduser("~"), ".cache", "promet-viewer"),
                    help="索引（SQLite）を置く場所")
    ap.add_argument("--rebuild", action="store_true", help="索引を作り直す")
    ap.add_argument("--no-browser", action="store_true", help="ブラウザを自動で開かない")
    a = ap.parse_args()

    budget = parse_size(a.budget) if a.budget else None
    db = indexer.cache_path(a.trace, a.cache_dir)
    # 容量の指定を変えたときはチェック結果が変わるので作り直す
    budget_tag = f"{db}.budget"
    prev_budget = open(budget_tag).read() if os.path.exists(budget_tag) else None
    if a.rebuild or not indexer.is_fresh(db, a.trace) or prev_budget != str(budget):
        print(f"索引を作成：{os.path.basename(a.trace)}")
        try:
            indexer.build(a.trace, db, budget=budget)
        except loaders.TraceFormatError as e:
            sys.exit(f"読み込めない：{e}")
        except Exception as e:  # 想定外のエラーは原因を追えるように詳細を出す
            import traceback
            traceback.print_exc()
            sys.exit(f"読み込み中にエラーが起きた：{type(e).__name__}: {e}")
        with open(budget_tag, "w") as f:
            f.write(str(budget))
    else:
        print(f"既存の索引を使用：{db}")

    src_index = None
    if a.src:
        import sources
        missing = [d for d in a.src if not os.path.isdir(d)]
        if missing:
            sys.exit(f"--src のフォルダが見つからない：{', '.join(missing)}")
        src_index = sources.SourceIndex(a.src)
        print(f"ソース：.java {src_index.n_files:,} 件を読み込み（{', '.join(a.src)}）")
    httpd, port = server.serve(db, a.host, a.port, src_index)
    url = f"http://{a.host}:{port}/"
    print(f"viewer：{url}　（Ctrl+C で終了）")
    if not a.no_browser:
        webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n終了")


if __name__ == "__main__":
    main()
