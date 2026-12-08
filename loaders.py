"""prometトレースの読み込み部分。

形式ごとの違いはこのファイルの中だけで吸収し、索引作成と表示の側には次の「共通形式」の
イベント種類だけを渡す。

対応している形式:
    v1           {"format":"promet", "events":[...]}
                 メソッド情報も値も各イベント種類にインラインで書かれる（現行のpromet出力）
    promet-byte  {"format":"promet-byte", "version":3, "capacity":B,
                  "compress":{"methods":bool, "objects":bool},
                  "methods":[...], "objects":[...], "events":[...]}
                 容量制御モードの出力。compress.methods が true なら methods 一覧を先に書き、
                 各イベント種類は "m" で参照する。compress.objects が true なら objects 一覧を
                 書き、value にはオブジェクトの id（文字列）だけを書く。

version の番号や format 名では分岐せず、methods・objects 一覧があるかどうかと、各イベントに "m" が
あるか、value が id 文字列かどうかで解決する。一覧やヘッダのキーはどの順番で書かれていてもよい
（一覧が events より後ろにある場合は、先に一覧だけを読んでから events を読む）。先頭のBOMも許す。

共通形式（1イベント種類 = 1つの dict）:
    {
      "index":     ファイル中の順番（0始まり）。イベント種類のIDとして使う
      "method":    {"loadedFrom", "filename", "cname", "mname", "mdesc", "mhash", "ref"}  ※展開済み。
                   ref は methods 一覧の id（インラインの形式では None）
      "line", "inst", "event", "attr"(dict), "valuetype", "freq", "record",
      "records":   [(value, seqnum, thread), ...]   ※ record 件。長さが食い違う場合は短い方に合わせる
      "lengths":   (len(value), len(seqnum), len(thread))   整合性チェック用
      "raw_bytes": 元ファイルでこのイベント種類が占めていたUTF-8バイト数（行末の区切りは含まない）
      "rec_bytes": そのうち value・seqnum・thread の中身（括弧を除く）が占めるバイト数。
                   raw_bytes との差がこのイベント種類の固定費
      "missing_method": m の参照先が methods 一覧に無ければ True
      "missing_objects": value の id のうち objects 一覧に無かったものの一覧
    }
value は次のどれか（オブジェクトは型名・文字列まで展開済み）:
    None                                   null
    int / float / bool                     プリミティブ値
    {"id": str, "type": str, "str"?: str}  オブジェクト（文字列なら "str" つき）
"""
import json
import re

CHUNK = 1 << 20  # 1MB ずつ読む
_ws = " \t\r\n"


class TraceFormatError(Exception):
    pass


class _Reader:
    """巨大なJSONを全部メモリに載せずに、トップレベルのキーと配列の要素を順に読む。"""

    def __init__(self, fp):
        self.fp = fp
        self.buf = ""
        self.pos = 0
        self.eof = False
        self.dec = json.JSONDecoder()

    def _fill(self):
        if self.eof:
            return False
        data = self.fp.read(CHUNK)
        if not data:
            self.eof = True
            return False
        self.buf = self.buf[self.pos:] + data
        self.pos = 0
        return True

    def _skip_ws(self):
        while True:
            while self.pos < len(self.buf) and self.buf[self.pos] in _ws:
                self.pos += 1
            if self.pos < len(self.buf) or not self._fill():
                return

    def _peek(self):
        self._skip_ws()
        return self.buf[self.pos] if self.pos < len(self.buf) else ""

    def _expect(self, ch):
        if self._peek() != ch:
            got = self.buf[self.pos:self.pos + 40]
            raise TraceFormatError(f"'{ch}' があるはずの位置に {got!r} がある")
        self.pos += 1

    def _value(self):
        """値を1つ読み、(値, その値のテキスト) を返す。"""
        self._skip_ws()
        while True:
            try:
                obj, end = self.dec.raw_decode(self.buf, self.pos)
                # 末尾がちょうどバッファ端の数値などは続きがあるかもしれない
                if end == len(self.buf) and not self.eof:
                    raise ValueError
                text = self.buf[self.pos:end]
                self.pos = end
                return obj, text
            except ValueError:
                if not self._fill():
                    if self.pos < len(self.buf):
                        obj, end = self.dec.raw_decode(self.buf, self.pos)
                        text = self.buf[self.pos:end]
                        self.pos = end
                        return obj, text
                    raise TraceFormatError("ファイルが途中で終わっている")

    def top_level(self):
        """トップレベルを (key, kind, payload) の列として返す。
        配列なら kind="item" で要素を1つずつ、それ以外は kind="value" で値をまとめて返す。"""
        self._expect("{")
        if self._peek() == "}":
            return
        while True:
            key, _ = self._value()
            self._expect(":")
            if self._peek() == "[":
                self.pos += 1
                if self._peek() == "]":
                    self.pos += 1
                else:
                    while True:
                        obj, text = self._value()
                        yield key, "item", (obj, text)
                        c = self._peek()
                        self.pos += 1
                        if c == "]":
                            break
                        if c != ",":
                            raise TraceFormatError(f"配列 {key} の区切りが不正: {c!r}")
            else:
                obj, _ = self._value()
                yield key, "value", obj
            c = self._peek()
            self.pos += 1
            if c == "}":
                return
            if c != ",":
                raise TraceFormatError(f"トップレベルの区切りが不正: {c!r}")


METHOD_KEYS = ("loadedFrom", "filename", "cname", "mname", "mdesc", "mhash")
_UNITS = {"K": 10**3, "M": 10**6, "G": 10**9, "KI": 2**10, "MI": 2**20, "GI": 2**30}


def parse_size(v):
    """5000000 / "5000000" / "5M" / "500MB" / "10MiB" をバイト数にする。読めなければ None。"""
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        return int(v)
    t = str(v).strip().upper().rstrip("B")
    try:
        for u in sorted(_UNITS, key=len, reverse=True):
            if t.endswith(u):
                return int(float(t[: -len(u)]) * _UNITS[u])
        return int(float(t))
    except ValueError:
        return None


def _list_positions(path):
    """トップレベルの "methods"・"objects"・"events" 配列が始まるおおよその位置（文字数）を返す。
    JSON の文字列の中の引用符はエスケープされるので、"key": の形はキーとしてしか現れない。"""
    pat = re.compile(r'"(methods|objects|events)"\s*:\s*\[')
    pos, base, tail = {}, 0, ""
    with open(path, encoding="utf-8-sig") as fp:
        while len(pos) < 3:
            chunk = fp.read(CHUNK)
            if not chunk:
                break
            buf = tail + chunk
            for m in pat.finditer(buf):
                pos.setdefault(m.group(1), base - len(tail) + m.start())
            tail = buf[-64:]
            base += len(chunk)
    return pos


def read_header(path):
    """先頭のヘッダ（最初の配列より前のキー）だけを読んで dict で返す。"""
    header = {}
    with open(path, encoding="utf-8-sig") as fp:
        for key, kind, payload in _Reader(fp).top_level():
            if kind != "value":
                break
            header[key] = payload
    return header


def _array_bytes(text, key):
    """イベント1件のテキストから "key":[ ... ] の中身（括弧を除く）のバイト数を求める。
    JSON の文字列の中の引用符は必ずエスケープされるので、"key": の形はキー以外には現れない。"""
    i = text.find(f'"{key}":')
    if i < 0:
        return 0
    j = i + len(key) + 3
    while text[j] in _ws:
        j += 1
    _, end = json.JSONDecoder().raw_decode(text, j)
    return max(len(text[j:end].encode("utf-8")) - 2, 0)


class Trace:
    """1つのトレースファイル。events() を回し終わると stats に集計が入る。"""

    def __init__(self, path):
        self.path = path
        self.header = read_header(path)
        self.stats = {}
        self._apply_header()

    def _apply_header(self):
        """ヘッダから format・version・compress・capacity を決める。events() の後にも呼び直し、
        配列より後ろに書かれたキーや、実際に一覧があったかどうかも反映する。"""
        h = self.header
        fmt = h.get("format")
        self.format = str(fmt) if fmt is not None else "promet"
        self.version = h.get("version", 1)
        comp = h.get("compress") if isinstance(h.get("compress"), dict) else {}
        self.compress = {
            "methods": bool(comp.get("methods")) or self.stats.get("methods_listed", 0) > 0,
            "objects": bool(comp.get("objects")) or self.stats.get("objects_listed", 0) > 0,
        }
        self.capacity = parse_size(h.get("capacity"))

    def label(self):
        """画面に出す形式名（例: promet-byte v3（重複除去：methods））"""
        if self.format == "promet" and not any(self.compress.values()):
            return f"promet v{self.version}"
        on = [k for k, v in self.compress.items() if v]
        return f"{self.format} v{self.version}（重複除去：{'・'.join(on) if on else 'なし'}）"

    def events(self):
        methods, objects = {}, {}
        used_methods, used_objects = set(), set()
        st = self.stats
        st.update(methods_listed=0, objects_listed=0, methods_bytes=0, objects_bytes=0,
                  missing_method_refs=0, missing_object_refs=0)

        def resolve(v, missing):
            if isinstance(v, str):  # objects 一覧への参照
                used_objects.add(v)
                o = objects.get(v)
                if o is None:
                    missing.append(v)
                    return {"id": v, "type": "（objects 一覧に無い）"}
                return o
            if isinstance(v, dict) and "id" in v:
                used_objects.add(str(v["id"]))
            return v

        def collect(key, obj, text):
            if key == "methods":
                methods[obj.get("id")] = obj
                st["methods_listed"] += 1
                st["methods_bytes"] += len(text.encode("utf-8"))
            else:
                oid = str(obj.get("id"))
                o = {"id": oid, "type": obj.get("type")}
                if "str" in obj:
                    o["str"] = obj["str"]
                objects[oid] = o
                st["objects_listed"] += 1
                st["objects_bytes"] += len(text.encode("utf-8"))

        # 一覧が events より後ろに書かれていたら、先に一覧だけを読む
        pos = _list_positions(self.path)
        ev_pos = pos.get("events")
        two_pass = ev_pos is not None and any(pos.get(k, -1) > ev_pos for k in ("methods", "objects"))
        if ev_pos is None:
            raise TraceFormatError("events 配列が見つからない")
        if two_pass:
            with open(self.path, encoding="utf-8-sig") as fp:
                for key, kind, payload in _Reader(fp).top_level():
                    if kind == "item" and key in ("methods", "objects"):
                        collect(key, *payload)

        with open(self.path, encoding="utf-8-sig") as fp:
            index = 0
            for key, kind, payload in _Reader(fp).top_level():
                if kind == "value":
                    self.header.setdefault(key, payload)  # 配列より後ろに書かれたヘッダのキー
                    continue
                obj, text = payload
                if key in ("methods", "objects"):
                    if not two_pass:
                        collect(key, obj, text)
                elif key == "events":
                    ev = obj
                    missing_method = False
                    if "m" in ev:
                        ref = ev["m"]
                        used_methods.add(ref)
                        m = methods.get(ref)
                        if m is None:
                            missing_method = True
                            st["missing_method_refs"] += 1
                            m = {"cname": "（methods 一覧に無い）", "mname": f"m={ref}"}
                        method = {k: m.get(k) for k in METHOD_KEYS}
                        method["ref"] = ref
                    else:
                        method = {k: ev.get(k) for k in METHOD_KEYS}
                        method["ref"] = None
                    missing = []
                    values = [resolve(v, missing) for v in ev.get("value", [])]
                    st["missing_object_refs"] += len(missing)
                    seqnums = ev.get("seqnum", [])
                    threads = ev.get("thread", [])
                    n = min(len(values), len(seqnums), len(threads))
                    yield {
                        "index": index,
                        "method": method,
                        "line": ev.get("line"),
                        "inst": ev.get("inst"),
                        "event": ev.get("event"),
                        "attr": ev.get("attr") or {},
                        "valuetype": ev.get("valuetype"),
                        "freq": ev.get("freq"),
                        "record": ev.get("record"),
                        "records": [(values[i], seqnums[i], threads[i]) for i in range(n)],
                        "lengths": (len(values), len(seqnums), len(threads)),
                        "raw_bytes": len(text.encode("utf-8")),
                        "rec_bytes": sum(_array_bytes(text, k) for k in ("value", "seqnum", "thread")),
                        "missing_method": missing_method,
                        "missing_objects": missing,
                    }
                    index += 1
        st["unused_methods"] = [r for r in methods if r not in used_methods]
        st["unused_objects"] = [o for o in objects if o not in used_objects]
        st["lists_after_events"] = two_pass
        self._apply_header()


def open_trace(path):
    return Trace(path)
