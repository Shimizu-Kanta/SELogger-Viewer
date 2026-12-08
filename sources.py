"""ソースコードの索引。--src で渡されたフォルダの下の .java を探し、トレースのクラスと結びつける。

使う情報は .java ファイルの中身だけ（package 宣言とファイル名）。ビルド設定やバグの情報などは読まない。
トレースの filename（例: org/apache/commons/lang3/math/NumberUtils、内部クラスは Foo$1）に対し、
package 宣言 + ファイル名が一致する .java を対応させる。同じ名前の候補が複数あるときは、
トレースに出てくる行番号がファイルの範囲に収まり、かつ実行された行がコードの行である割合が高いものを選ぶ。
"""
import os
import re
import threading

PKG_RE = re.compile(r"^\s*package\s+([\w.]+)\s*;", re.M)
SKIP_DIRS = {".git", ".svn", ".hg", "node_modules", "build", "target", "bin", "out", "build-tests"}


def _read_text(path):
    with open(path, "rb") as f:
        data = f.read()
    for enc in ("utf-8", "cp1252", "latin-1"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _strip_comments(text):
    """コメントを空白に置き換える（行番号は保つ）。文字列リテラルの中は変えない。"""
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if c == '"' or c == "'":
            j = i + 1
            while j < n and text[j] != c and text[j] != "\n":
                j += 2 if text[j] == "\\" else 1
            out.append(text[i:j + 1]); i = j + 1
        elif text.startswith("//", i):
            j = text.find("\n", i)
            j = n if j < 0 else j
            out.append(" " * (j - i)); i = j
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append("".join("\n" if ch == "\n" else " " for ch in text[i:j])); i = j
        else:
            out.append(c); i += 1
    return "".join(out)


class SourceIndex:
    def __init__(self, roots):
        self.roots = [os.path.abspath(r) for r in roots]
        self.by_key = {}        # "pkg/path/Name" → [絶対パス, ...]
        self.n_files = 0
        self.cache = {}         # 絶対パス → {"lines": [...], "code": set(行番号)}
        self.lock = threading.Lock()
        for root in self.roots:
            for d, dirs, files in os.walk(root):
                dirs[:] = sorted(x for x in dirs if x not in SKIP_DIRS and not x.startswith("."))
                for fn in sorted(files):
                    if not fn.endswith(".java"):
                        continue
                    p = os.path.join(d, fn)
                    try:
                        with open(p, "rb") as f:
                            head = f.read(16384).decode("latin-1")
                    except OSError:
                        continue
                    m = PKG_RE.search(_strip_comments(head))
                    pkg = m.group(1).replace(".", "/") + "/" if m else ""
                    self.by_key.setdefault(pkg + fn[:-5], []).append(p)
                    self.n_files += 1

    @staticmethod
    def key_of(trace_filename):
        """トレースの filename から .java のキーを作る（内部クラス・無名クラスは外側のファイル）"""
        k = (trace_filename or "").replace("\\", "/").replace(".", "/") if "/" not in (trace_filename or "") else trace_filename
        d, _, base = k.rpartition("/")
        base = base.split("$", 1)[0]
        return f"{d}/{base}" if d else base

    def load(self, path):
        with self.lock:
            hit = self.cache.get(path)
        if hit:
            return hit
        text = _read_text(path).replace("\r\n", "\n").replace("\r", "\n")
        lines = [ln.expandtabs(4) for ln in text.split("\n")]
        stripped = _strip_comments(text).split("\n")
        code = {i + 1 for i, ln in enumerate(stripped) if ln.strip()}
        rec = {"path": path, "lines": lines, "code": code}
        with self.lock:
            self.cache[path] = rec
        return rec

    def candidates(self, trace_filename):
        return self.by_key.get(self.key_of(trace_filename), [])

    def match(self, trace_filename, trace_lines):
        """trace_lines（トレースでこのファイルに出てくる行番号）に最も合う .java を返す。
        戻り値: (ソース or None, 一致率)。一致率 = トレースの行のうちコードの行である割合"""
        best, best_rate = None, -1.0
        lines = [l for l in trace_lines if l and l > 0]
        for p in self.candidates(trace_filename):
            src = self.load(p)
            if lines and max(lines) > len(src["lines"]):
                rate = 0.0
            else:
                rate = sum(1 for l in lines if l in src["code"]) / len(lines) if lines else 1.0
            if rate > best_rate:
                best, best_rate = src, rate
        return best, (best_rate if best else None)

    def rel(self, path):
        for r in self.roots:
            if path.startswith(r + os.sep):
                return os.path.relpath(path, os.path.dirname(r))
        return path
