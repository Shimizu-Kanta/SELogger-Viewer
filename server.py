"""索引（SQLite）を読み、ブラウザ向けのJSON APIと画面のファイルを返す小さなHTTPサーバ。"""
import json
import os
import re
import sqlite3
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

STATIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8"}

REC_COLS = """r.et_id, r.idx, r.seqnum, r.thread, r.vkind, r.prim, r.obj_id, o.type, o.str"""


def _value(vkind, prim, oid, otype, ostr):
    if vkind == 0:
        return {"k": "prim", "v": json.loads(prim)}
    if vkind == 1:
        return {"k": "null"}
    v = {"k": "obj", "id": oid, "type": otype}
    if ostr is not None:
        v["str"] = ostr
    return v


class Api:
    def __init__(self, db_path, src_index=None):
        self.db_path = db_path
        self.src = src_index          # sources.SourceIndex（--src が無ければ None）
        self.src_cache = {}
        self.local = threading.local()
        self.frame_cache = {}
        self.cache_lock = threading.Lock()

    @property
    def con(self):
        c = getattr(self.local, "con", None)
        if c is None:
            c = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True, check_same_thread=False)
            self.local.con = c
        return c

    def q(self, sql, args=()):
        return self.con.execute(sql, args).fetchall()

    # ---- 概要 ----
    def summary(self, p):
        meta = dict(self.q("SELECT key, value FROM meta"))
        for k in ("version", "file_size", "n_types", "n_records", "n_methods", "n_objects",
                  "seq_min", "seq_max", "n_frames", "n_inferred", "max_depth",
                  "methods_bytes", "objects_bytes", "methods_listed", "objects_listed"):
            meta[k] = int(meta[k]) if meta.get(k) not in (None, "None") else None
        meta["budget"] = int(meta["budget"]) if meta.get("budget") not in (None, "None") else None
        meta["threads"] = json.loads(meta["threads"])
        meta["compress"] = json.loads(meta.get("compress") or "{}")
        meta["header"] = json.loads(meta.get("header") or "{}")
        if meta.get("budget_source") in (None, "None"):
            meta["budget_source"] = None
        # 容量の内訳：ファイル全体 = 一覧（methods・objects）+ イベントの固定費 + record（value・seqnum・thread の中身）
        # + ヘッダや区切りなどの残り
        ev_raw, ev_rec = self.q("SELECT COALESCE(SUM(raw_bytes), 0), COALESCE(SUM(rec_bytes), 0) FROM event_types")[0]
        lists = meta["methods_bytes"] + meta["objects_bytes"]
        meta["bytes"] = {"methods": meta["methods_bytes"], "objects": meta["objects_bytes"],
                         "event_fixed": ev_raw - ev_rec, "record": ev_rec,
                         "other": meta["file_size"] - lists - ev_raw}
        meta["events"] = [{"event": e, "types": n, "records": r} for e, n, r in self.q(
            "SELECT event, COUNT(*), SUM(record) FROM event_types GROUP BY event ORDER BY 3 DESC")]
        meta["vclasses"] = [{"vclass": v, "types": n, "records": r, "freq": f, "bytes": b, "rec_bytes": rb}
                            for v, n, r, f, b, rb in self.q(
            "SELECT vclass, COUNT(*), SUM(record), SUM(freq), SUM(raw_bytes), SUM(rec_bytes) FROM event_types GROUP BY vclass")]
        meta["checks"] = [{"code": c, "severity": s, "title": t, "count": n} for c, s, t, n in self.q(
            "SELECT code, severity, title, count FROM check_results ORDER BY ord")]
        meta["sources"] = self._sources_summary()
        return meta

    # ---- ブラウズ（クラス → メソッド → イベント種類）----
    def classes(self, p):
        q = p.get("q", "")
        sql = """SELECT m.cname, COUNT(DISTINCT m.id), COUNT(e.id), SUM(e.record), SUM(e.freq), SUM(e.raw_bytes)
                 FROM methods m JOIN event_types e ON e.method_id = m.id"""
        args = []
        if q:
            sql += " WHERE m.cname LIKE ? OR m.mname LIKE ?"
            args = [f"%{q}%", f"%{q}%"]
        sql += " GROUP BY m.cname ORDER BY m.cname LIMIT 5000"
        return [{"cname": c, "methods": nm, "types": nt, "records": r, "freq": f, "bytes": b}
                for c, nm, nt, r, f, b in self.q(sql, args)]

    def methods(self, p):
        cname = p.get("cname", "")
        q = p.get("q", "")
        sql = """SELECT m.id, m.mname, m.mdesc, COUNT(e.id), SUM(e.record), SUM(e.freq), SUM(e.raw_bytes), MIN(e.line)
                 FROM methods m JOIN event_types e ON e.method_id = m.id WHERE m.cname = ?"""
        args = [cname]
        if q and q.lower() not in cname.lower():
            sql += " AND m.mname LIKE ?"
            args.append(f"%{q}%")
        sql += " GROUP BY m.id ORDER BY MIN(e.line), m.mname"
        return [{"id": i, "mname": n, "mdesc": d, "types": nt, "records": r, "freq": f, "bytes": b, "line": l}
                for i, n, d, nt, r, f, b, l in self.q(sql, args)]

    def _type_row(self, row):
        (i, line, inst, event, attr, vt, vc, freq, rec, rb, rcb) = row
        return {"id": i, "line": line, "inst": inst, "event": event, "attr": json.loads(attr),
                "valuetype": vt, "vclass": vc, "freq": freq, "record": rec, "bytes": rb, "rec_bytes": rcb}

    TYPE_COLS = "id, line, inst, event, attr, valuetype, vclass, freq, record, raw_bytes, rec_bytes"

    def types(self, p):
        mid = int(p["method"])
        return [self._type_row(r) for r in self.q(
            f"SELECT {self.TYPE_COLS} FROM event_types WHERE method_id = ? ORDER BY inst, id", (mid,))]

    def type(self, p):
        et = int(p["id"])
        row = self.q(f"SELECT {self.TYPE_COLS}, method_id FROM event_types WHERE id = ?", (et,))
        if not row:
            raise KeyError(f"イベント種類 {et} は存在しない")
        d = self._type_row(row[0][:-1])
        m = self.q("SELECT id, loaded_from, filename, cname, mname, mdesc, mhash, ref FROM methods WHERE id = ?",
                   (row[0][-1],))[0]
        d["method"] = dict(zip(("id", "loadedFrom", "filename", "cname", "mname", "mdesc", "mhash", "ref"), m))
        d["issues"] = [{"code": c, "message": msg} for c, msg in self.q(
            "SELECT code, message FROM issues WHERE et_id = ?", (et,))]
        d["code"] = self._code(d["method"]["filename"], d["line"])
        d["src_file"] = self._src_key(d["method"]["filename"]) if self._src_for(d["method"]["filename"]) else None
        return d

    def records(self, p):
        et = int(p["id"])
        off = int(p.get("offset", 0))
        lim = min(int(p.get("limit", 200)), 2000)
        rows = self.q(f"""SELECT {REC_COLS}, r.frame FROM records r LEFT JOIN objects o ON o.id = r.obj_id
                          WHERE r.et_id = ? AND r.idx >= ? ORDER BY r.idx LIMIT ?""", (et, off, lim))
        return [{"idx": i, "seqnum": s, "thread": t, "value": _value(vk, pr, oid, ot, os_), "frame": fr}
                for _, i, s, t, vk, pr, oid, ot, os_, fr in rows]

    # ---- タイムライン ----
    def timeline(self, p):
        lim = min(int(p.get("limit", 200)), 1000)
        where, args = [], []
        if p.get("thread", "") != "":
            where.append("r.thread = ?"); args.append(int(p["thread"]))
        if p.get("event"):
            evs = [e for e in p["event"].split(",") if e]
            where.append(f"e.event IN ({','.join('?' * len(evs))})"); args += evs
        if p.get("cls"):
            where.append("(m.cname LIKE ? OR m.mname LIKE ?)"); args += [f"%{p['cls']}%"] * 2
        base = f"""SELECT {REC_COLS}, e.event, e.line, e.attr, e.valuetype, m.cname, m.mname, r.frame, r.depth, m.filename
                   FROM records r JOIN event_types e ON e.id = r.et_id JOIN methods m ON m.id = e.method_id
                   LEFT JOIN objects o ON o.id = r.obj_id"""

        def fetch(cond, cargs, order, n):
            w = " AND ".join(where + [cond])
            return self.q(f"{base} WHERE {w} ORDER BY r.seqnum {order} LIMIT ?", args + cargs + [n])

        if "before" in p:
            rows = list(reversed(fetch("r.seqnum < ?", [int(p["before"])], "DESC", lim)))
        elif "around" in p:
            a = int(p["around"])
            rows = list(reversed(fetch("r.seqnum < ?", [a], "DESC", lim // 4))) + fetch("r.seqnum >= ?", [a], "ASC", lim - lim // 4)
        else:
            rows = fetch("r.seqnum >= ?", [int(p.get("after", -1)) + 1 if "after" in p else -(1 << 62)], "ASC", lim)

        out = []
        for et, i, s, t, vk, pr, oid, ot, os_, ev, line, attr, vt, cn, mn, fr, dp, fn in rows:
            out.append({"et": et, "idx": i, "seqnum": s, "thread": t, "value": _value(vk, pr, oid, ot, os_),
                        "event": ev, "line": line, "attr": json.loads(attr), "valuetype": vt,
                        "cname": cn, "mname": mn, "frame": fr, "depth": dp, "code": self._code(fn, line)})
        has_prev = bool(out) and bool(fetch("r.seqnum < ?", [out[0]["seqnum"]], "DESC", 1))
        has_next = bool(out) and bool(fetch("r.seqnum > ?", [out[-1]["seqnum"]], "ASC", 1))
        return {"rows": out, "has_prev": has_prev, "has_next": has_next}

    # ---- オブジェクト ----
    def object(self, p):
        oid = p["id"]
        o = self.q("SELECT id, type, str FROM objects WHERE id = ?", (oid,))
        if not o:
            raise KeyError(f"オブジェクト {oid} は存在しない")
        off = int(p.get("offset", 0))
        lim = min(int(p.get("limit", 200)), 1000)
        total = self.q("SELECT COUNT(*) FROM records WHERE obj_id = ?", (oid,))[0][0]
        rows = self.q("""SELECT r.seqnum, r.thread, r.et_id, e.event, e.line, e.attr, m.cname, m.mname, r.frame
                         FROM records r JOIN event_types e ON e.id = r.et_id JOIN methods m ON m.id = e.method_id
                         WHERE r.obj_id = ? ORDER BY r.seqnum LIMIT ? OFFSET ?""", (oid, lim, off))
        array = None
        if (o[0][1] or "").startswith("["):
            ops = self.q("""SELECT a.seqnum, a.thread, a.frame, a.op, a.idx, a.vkind, a.prim, a.obj_id, ob.type, ob.str, a.length
                            FROM array_ops a LEFT JOIN objects ob ON ob.id = a.obj_id
                            WHERE a.array_id = ? ORDER BY a.seqnum LIMIT 20001""", (oid,))
            array = {"truncated": len(ops) > 20000, "ops": [
                {"seqnum": sq, "thread": th, "frame": fr, "op": op, "idx": ix, "length": ln,
                 "value": None if vk is None else _value(vk, pr, ob, ot, os_)}
                for sq, th, fr, op, ix, vk, pr, ob, ot, os_, ln in ops[:20000]]}
        return {"id": o[0][0], "type": o[0][1], "str": o[0][2], "total": total, "array": array,
                "uses": [{"seqnum": s, "thread": t, "et": et, "event": ev, "line": l, "attr": json.loads(a),
                          "cname": c, "mname": mn, "frame": fr} for s, t, et, ev, l, a, c, mn, fr in rows]}

    # ---- フレーム（メソッドの1回の実行）----
    FRAME_COLS = """f.id, f.thread, f.parent, f.depth, f.start_seq, f.end_seq, f.entry_seq, f.exit_seq,
                    f.exit_kind, f.call_seq, f.n_rec, m.id, m.cname, m.mname, m.mdesc"""

    def _frame_row(self, r):
        (i, th, par, dp, st, en, ent, ex, exk, cs, n, mid, cn, mn, md) = r
        return {"id": i, "thread": th, "parent": par, "depth": dp, "start": st, "end": en,
                "inferred_entry": ent is None, "exit_seq": ex, "exit_kind": exk, "call_seq": cs, "n": n,
                "method": {"id": mid, "cname": cn, "mname": mn, "mdesc": md}}

    def _frame_get(self, fid):
        r = self.q(f"SELECT {self.FRAME_COLS} FROM frames f JOIN methods m ON m.id = f.method_id WHERE f.id = ?", (fid,))
        if not r:
            raise KeyError(f"フレーム {fid} は存在しない")
        return self._frame_row(r[0])

    def _rec_value(self, seq, thread):
        r = self.q("""SELECT r.vkind, r.prim, r.obj_id, o.type, o.str, e.valuetype FROM records r
                      JOIN event_types e ON e.id = r.et_id LEFT JOIN objects o ON o.id = r.obj_id
                      WHERE r.seqnum = ? AND r.thread = ?""", (seq, thread))
        if not r or r[0][5] == "void":
            return None
        return _value(*r[0][:5])

    def _params(self, frame_ids):
        """フレームごとの this と引数（METHOD_ENTRY / METHOD_PARAM の記録）"""
        out = {f: [] for f in frame_ids}
        if not frame_ids:
            return out
        rows = self.q(f"""SELECT r.frame, e.event, e.attr, r.vkind, r.prim, r.obj_id, o.type, o.str
                          FROM records r JOIN event_types e ON e.id = r.et_id LEFT JOIN objects o ON o.id = r.obj_id
                          WHERE r.frame IN ({",".join("?" * len(frame_ids))})
                            AND (e.event = 'METHOD_PARAM' OR (e.event = 'METHOD_ENTRY' AND e.attr LIKE '%"name"%'))
                          ORDER BY r.seqnum""", frame_ids)
        for fr, ev, attr, vk, pr, oid, ot, os_ in rows:
            a = json.loads(attr)
            out[fr].append({"name": a.get("name", f"arg{a.get('index')}"), "value": _value(vk, pr, oid, ot, os_)})
        return out

    def frames(self, p):
        mid = int(p["method"])
        off = int(p.get("offset", 0))
        lim = min(int(p.get("limit", 100)), 500)
        total = self.q("SELECT COUNT(*) FROM frames WHERE method_id = ?", (mid,))[0][0]
        rows = [self._frame_row(r) for r in self.q(
            f"""SELECT {self.FRAME_COLS} FROM frames f JOIN methods m ON m.id = f.method_id
                WHERE f.method_id = ? ORDER BY f.start_seq LIMIT ? OFFSET ?""", (mid, lim, off))]
        params = self._params([f["id"] for f in rows])
        for f in rows:
            f["params"] = params[f["id"]]
            f["ret"] = self._rec_value(f["exit_seq"], f["thread"]) if f["exit_seq"] is not None else None
        m = self.q("SELECT cname, mname, mdesc FROM methods WHERE id = ?", (mid,))[0]
        return {"method": {"id": mid, "cname": m[0], "mname": m[1], "mdesc": m[2]}, "total": total, "frames": rows}

    VAR_EVENTS = {"METHOD_PARAM", "LOCAL_STORE", "LOCAL_LOAD", "LOCAL_INCREMENT", "PUT_STATIC_FIELD",
                  "GET_STATIC_FIELD", "PUT_INSTANCE_FIELD", "PUT_INSTANCE_FIELD_BEFORE_INITIALIZATION",
                  "PUT_INSTANCE_FIELD_VALUE", "GET_INSTANCE_FIELD", "GET_INSTANCE_FIELD_RESULT"}
    MAX_FRAME_RECORDS = 50000

    def _frame_ops(self, fid):
        """1回の実行（フレーム）の記録をたどり、呼び出し・変数の操作・値の流れの手がかりをまとめる。
        メソッドをまたいだ値の追跡でも使うので、結果をキャッシュする。"""
        with self.cache_lock:
            hit = self.frame_cache.get(fid)
        if hit is not None:
            return hit
        f = self._frame_get(fid)
        f["params"] = self._params([fid])[fid]
        f["ret"] = self._rec_value(f["exit_seq"], f["thread"]) if f["exit_seq"] is not None else None

        children = {c["call_seq"]: c for c in (self._frame_row(r) for r in self.q(
            f"""SELECT {self.FRAME_COLS} FROM frames f JOIN methods m ON m.id = f.method_id
                WHERE f.parent = ? ORDER BY f.start_seq""", (fid,)))}
        orphans = [c for k, c in children.items() if k is None]

        rows = self.q("""SELECT r.seqnum, e.event, e.line, e.attr, r.vkind, r.prim, r.obj_id, o.type, o.str, e.valuetype
                         FROM records r JOIN event_types e ON e.id = r.et_id LEFT JOIN objects o ON o.id = r.obj_id
                         WHERE r.frame = ? ORDER BY r.seqnum LIMIT ?""", (fid, self.MAX_FRAME_RECORDS + 1))
        f["truncated"] = len(rows) > self.MAX_FRAME_RECORDS
        rows = rows[: self.MAX_FRAME_RECORDS]

        calls, cur_call = [], None
        ops, pend = [], None
        this_id = next((pp["value"].get("id") for pp in f["params"] if pp["name"] == "this"), None)
        # 値の流れの推定用：直前に値を出した記録（変数の読み取り・呼び出しの戻り値・定数）
        # 同じ行の中で、同じ値が次の書き込み・引数・戻り値に使われたら、そこへ流れたとみなす
        producers = []
        same = lambda x, y: x is not None and y is not None and json.dumps(x, sort_keys=True) == json.dumps(y, sort_keys=True)

        def find_producer(val, line, kinds):
            for pr_ in reversed(producers[-6:]):
                if pr_["line"] == line and pr_["kind"] in kinds and same(pr_["value"], val):
                    return pr_
            return None

        for seq, ev, line, attr, vk, pr, oid, ot, os_, vt in rows:
            a = json.loads(attr)
            val = _value(vk, pr, oid, ot, os_)
            f.setdefault("own", []).append([seq, line, ev])
            # 呼び出し（記録対象外のライブラリ呼び出しも含む）
            if ev == "CALL":
                cur_call = {"seq": seq, "line": line, "owner": a.get("owner"), "name": a.get("name"),
                            "desc": a.get("desc"), "args": [], "ret": None, "returned": False,
                            "receiver": val if a.get("methodtype") == "instance" and vk == 2 else None}
                ch = children.pop(seq, None)
                if ch:
                    cur_call["frame"] = ch["id"]
                    cur_call["end"] = ch["end"]
                    cur_call["inferred"] = ch["inferred_entry"]
                calls.append(cur_call)
                if cur_call["receiver"] is not None:
                    dest = {"call": cur_call["name"], "owner": cur_call["owner"], "receiver": True,
                            "frame": cur_call.get("frame"), "seq": seq}
                    src = find_producer(val, line, ("read", "call"))
                    if src and src["kind"] == "read" and "to" not in src["op"]:
                        src["op"]["to"] = dest
                    elif src and src["kind"] == "call" and "ret_to" not in src["call"]:
                        src["call"]["ret_to"] = dest
            elif ev == "CALL_PARAM" and cur_call:
                cur_call["args"].append(val)
                dest = {"call": cur_call["name"], "owner": cur_call["owner"], "arg": len(cur_call["args"]) - 1,
                        "frame": cur_call.get("frame"), "seq": cur_call["seq"]}
                src = find_producer(val, line, ("read", "call", "const"))
                if src and src["kind"] == "read" and "to" not in src["op"]:
                    src["op"]["to"] = dest
                elif src and src["kind"] == "call" and "ret_to" not in src["call"]:
                    src["call"]["ret_to"] = dest
                elif src and src["kind"] == "const":
                    cur_call.setdefault("arg_const", []).append(dest["arg"])
            elif ev == "CALL_RETURN" and cur_call and not cur_call["returned"]:
                cur_call["returned"] = True
                if vt != "void":
                    cur_call["ret"] = val
                    producers.append({"kind": "call", "line": line, "value": val, "call": cur_call})
            elif ev == "OBJECT_CONSTANT_LOAD":
                producers.append({"kind": "const", "line": line, "value": val})
            elif ev in ("NEW_OBJECT_CREATED", "NEW_ARRAY_RESULT"):
                producers.append({"kind": "new", "line": line, "value": val})
            elif ev == "METHOD_NORMAL_EXIT" and vt != "void":
                src = find_producer(val, line, ("read", "call"))
                if src and src["kind"] == "read" and "to" not in src["op"]:
                    src["op"]["to"] = {"ret": True}
                elif src and src["kind"] == "call" and "ret_to" not in src["call"]:
                    src["call"]["ret_to"] = {"ret": True}
                f["ret_src"] = src and ({"read": src["op"]["seq"]} if src["kind"] == "read" else {"call": src["call"]["seq"]})
            # 変数とフィールド
            op = None
            if ev == "METHOD_ENTRY" and "name" in a:
                op = {"kind": "this", "key": "this", "label": "this", "op": "init"}
            elif ev == "METHOD_PARAM":
                op = {"kind": "param", "key": f"v{a.get('index')}:{a.get('name')}", "label": a.get("name"), "op": "init"}
            elif ev.startswith("LOCAL_"):
                name = a.get("name")
                if not name or name == "(unavailable)":  # デバッグ情報に変数名が無い
                    name = f"local#{a.get('varindex')}"
                op = {"kind": "local", "key": f"v{a.get('varindex')}:{name}", "label": name,
                      "op": {"LOCAL_STORE": "write", "LOCAL_LOAD": "read", "LOCAL_INCREMENT": "inc"}[ev]}
                if ev == "LOCAL_INCREMENT":
                    op["amount"] = a.get("amount")
            elif ev in ("PUT_STATIC_FIELD", "GET_STATIC_FIELD"):
                owner = (a.get("owner") or "").replace("/", ".")
                op = {"kind": "static", "key": f"{owner}.{a.get('name')}", "label": f"{owner.rsplit('.', 1)[-1]}.{a.get('name')}",
                      "op": "write" if ev.startswith("PUT") else "read"}
            elif ev in ("PUT_INSTANCE_FIELD", "PUT_INSTANCE_FIELD_BEFORE_INITIALIZATION", "GET_INSTANCE_FIELD"):
                target = oid if vk == 2 else (this_id if ev.endswith("INITIALIZATION") else None)
                pend = {"seq": seq, "target": target, "ttype": ot, "name": a.get("name"),
                        "op": "read" if ev.startswith("GET") else "write"}
            elif ev in ("PUT_INSTANCE_FIELD_VALUE", "GET_INSTANCE_FIELD_RESULT") and pend and pend["seq"] == seq - 1:
                t = pend["target"]
                if t is not None and t == this_id:
                    label, key = f"this.{pend['name']}", f"this.{pend['name']}"
                elif t is not None:
                    tt = (pend["ttype"] or "").rsplit(".", 1)[-1]
                    label, key = f"{tt}@{t}.{pend['name']}", f"{t}.{pend['name']}"
                else:
                    label = key = f"?.{pend['name']}"
                op = {"kind": "field", "key": key, "label": label, "op": pend["op"]}
                if t is not None:
                    op["target"] = t
                pend = None
            if op:
                op.update({"seq": seq, "line": line, "value": val})
                if a.get("type"):
                    op["vtype"] = a["type"]
                if op["op"] in ("write", "init") and op["kind"] != "this" and op["kind"] != "param":
                    src = find_producer(val, line, ("read", "call", "const", "new"))
                    if src and src["kind"] == "new":
                        op["from"] = {"new": (val or {}).get("type") if isinstance(val, dict) else None}
                    elif src and src["kind"] == "read" and src["op"]["key"] != op["key"]:
                        op["from"] = {"var": src["op"]["label"], "seq": src["op"]["seq"]}
                        src["op"].setdefault("to", {"var": op["label"], "seq": seq})
                    elif src and src["kind"] == "call":
                        c = src["call"]
                        op["from"] = {"call": c["name"], "owner": c["owner"], "frame": c.get("frame"), "seq": c["seq"]}
                        c.setdefault("ret_to", {"var": op["label"], "seq": seq})
                    elif src and src["kind"] == "const":
                        op["from"] = {"const": True}
                elif op["kind"] == "param":
                    op["from"] = {"caller": True}
                ops.append(op)
                if op["op"] == "read":
                    producers.append({"kind": "read", "line": line, "value": val, "op": op})
        f.setdefault("own", [])
        f["calls"] = calls
        f["orphans"] = [{"frame": c["id"], "owner": c["method"]["cname"], "name": c["method"]["mname"],
                         "seq": c["start"], "inferred": c["inferred_entry"]} for c in orphans]
        f["vars"] = ops
        with self.cache_lock:
            self.frame_cache[fid] = f
            while len(self.frame_cache) > 300:
                self.frame_cache.pop(next(iter(self.frame_cache)))
        return f

    def frame(self, p):
        fid = int(p["id"])
        f = dict(self._frame_ops(fid))
        f["src"] = self._frame_source(f)
        # 呼び出し元をたどる
        anc, cur = [], f["parent"]
        while cur is not None and len(anc) < 200:
            a = self._frame_get(cur)
            anc.append({"id": a["id"], "cname": a["method"]["cname"], "mname": a["method"]["mname"],
                        "inferred_entry": a["inferred_entry"]})
            cur = a["parent"]
        f["ancestors"] = list(reversed(anc))
        f["arrays"] = [{"id": i, "type": t, "writes": w, "reads": r} for i, t, w, r in self.q(
            """SELECT a.array_id, o.type, SUM(a.op = 'store'), SUM(a.op = 'load') FROM array_ops a
               LEFT JOIN objects o ON o.id = a.array_id WHERE a.frame = ? GROUP BY a.array_id
               ORDER BY MIN(a.seqnum)""", (fid,))]
        return f


    # ---- メソッドをまたいだ値の追跡 ----
    # 「値の持ち主」= (フレーム, 変数, その値を書き込んだ seqnum)。1つの持ち主は、その書き込みから
    # 同じ変数への次の書き込みまでの操作を持つ。持ち主の読み取りに付いた渡し先（to）や、
    # 書き込みに付いた出どころ（from）を手がかりに、別の変数・別のフレームへ渡っていく先をたどる。
    MAX_FLOW_NODES = 160

    def _span(self, fid, key, seq):
        ops = [o for o in self._frame_ops(fid)["vars"] if o["key"] == key]
        if not ops:
            return []
        start = 0
        for i, o in enumerate(ops):
            if o["seq"] > seq:
                break
            if o["op"] != "read":
                start = i
        end = len(ops)
        for i in range(start + 1, len(ops)):
            if ops[i]["op"] != "read":
                end = i
                break
        return ops[start:end]

    def _mlabel(self, fid):
        m = self._frame_ops(fid)["method"]
        return {"cname": m["cname"], "mname": m["mname"]}

    def _node(self, nodes, fid, key, seq):
        ops = self._span(fid, key, seq)
        if not ops:
            return None
        nid = f"{fid}:{key}:{ops[0]['seq']}"
        if nid not in nodes:
            o = ops[0]
            nodes[nid] = {"id": nid, "type": "var", "frame": fid, "method": self._mlabel(fid), "key": key,
                          "label": o["label"], "kind": o["kind"], "value": o["value"], "vtype": o.get("vtype"),
                          "seq": o["seq"], "line": o["line"], "op": o["op"],
                          "reads": sum(1 for x in ops if x["op"] == "read"), "last": ops[-1]["seq"]}
        return nid

    def _leaf(self, nodes, label, note, frame=None, seq=None, value=None):
        nid = f"leaf{len(nodes)}"
        nodes[nid] = {"id": nid, "type": "leaf", "label": label, "note": note, "frame": frame, "seq": seq, "value": value}
        return nid

    def _param_key(self, fid, dest):
        """呼び出し先フレームで、渡された値を受け取った引数（またはレシーバの this）の変数"""
        ops = self._frame_ops(fid)["vars"]
        if dest.get("receiver"):
            o = next((o for o in ops if o["kind"] == "this"), None)
        else:
            params = [o for o in ops if o["kind"] == "param" and o["op"] == "init"]
            k = dest.get("arg", 0)
            o = params[k] if k < len(params) else None
        return (o["key"], o["seq"]) if o else None

    def _call_name(self, d):
        return f"{(d.get('owner') or '').replace('/', '.').rsplit('.', 1)[-1]}.{d.get('call')}()"

    def _follow(self, nodes, fid, dest, line):
        """フレーム fid の中の渡し先 dest から、値が次に入る先（ノード）と矢印の説明を返す"""
        out = []
        if dest.get("var"):
            o = next((o for o in self._frame_ops(fid)["vars"] if o["seq"] == dest["seq"]), None)
            if o:
                out.append((self._node(nodes, fid, o["key"], o["seq"]), f"L{line} {o['label']} に代入", "assign"))
        elif dest.get("ret"):
            out += self._follow_return(nodes, fid)
        elif dest.get("call"):
            how = "レシーバとして" if dest.get("receiver") else f"引数{dest.get('arg', 0)}として"
            if dest.get("frame") is not None:
                pk = self._param_key(dest["frame"], dest)
                if pk:
                    out.append((self._node(nodes, dest["frame"], pk[0], pk[1]), f"L{line} {how} {self._call_name(dest)} へ", "call"))
            else:
                out.append((self._leaf(nodes, self._call_name(dest), "記録対象外のメソッドに渡す", fid, dest.get("seq")),
                            f"L{line} {how}", "external"))
        return out

    def _follow_return(self, nodes, fid):
        """戻り値として返した値が、呼び出し元のどこに入ったか"""
        f = self._frame_ops(fid)
        if f["parent"] is None:
            return [(self._leaf(nodes, "呼び出し元", "呼び出し元の記録が無い"), "戻り値", "return")]
        pf = self._frame_ops(f["parent"])
        call = next((c for c in pf["calls"] if c.get("frame") == fid), None)
        if call is None:
            return [(self._leaf(nodes, self._mlabel(f["parent"])["mname"], "呼び出しの記録が無い", f["parent"]), "戻り値", "return")]
        rt = call.get("ret_to")
        if not rt:
            return [(self._leaf(nodes, f"{self._mlabel(f['parent'])['mname']} の中", "戻り値は使われなかった（記録上）",
                                f["parent"], call["seq"], call.get("ret")), f"L{call['line']} 戻り値", "return")]
        return [(n, f"戻り値 → {lab}", "return") for n, lab, _ in self._follow(nodes, f["parent"], rt, call["line"])]

    def _field_readers(self, nodes, node):
        """フィールドに書いた値を、後から別のフレームで読んだ所（次の書き込みまで）"""
        o = next((o for o in self._frame_ops(node["frame"])["vars"] if o["seq"] == node["seq"]), None)
        if not o or o["op"] not in ("write", "init") or o["kind"] not in ("field", "static"):
            return []
        name = o["key"].rsplit(".", 1)[-1]
        f0 = self._frame_ops(node["frame"])
        this_id = next((pp["value"].get("id") for pp in f0["params"] if pp["name"] == "this"), None)
        if o["kind"] == "field":
            target = o.get("target") or (this_id if o["key"].startswith("this.") else None)
            if not target:
                return []
            rows = self.q("""SELECT r.seqnum, r.frame, e.event, e.attr FROM records r JOIN event_types e ON e.id = r.et_id
                             WHERE r.obj_id = ? AND r.seqnum > ? AND e.event IN
                               ('GET_INSTANCE_FIELD', 'PUT_INSTANCE_FIELD', 'PUT_INSTANCE_FIELD_BEFORE_INITIALIZATION')
                             ORDER BY r.seqnum LIMIT 2000""", (target, o["seq"]))
        else:
            owner = o["key"].rsplit(".", 1)[0]
            rows = self.q("""SELECT r.seqnum, r.frame, e.event, e.attr FROM records r JOIN event_types e ON e.id = r.et_id
                             WHERE e.event IN ('GET_STATIC_FIELD', 'PUT_STATIC_FIELD') AND r.seqnum > ?
                             ORDER BY r.seqnum LIMIT 5000""", (o["seq"],))
        out, seen = [], set()
        for seq, fr, ev, attr in rows:
            a = json.loads(attr)
            if a.get("name") != name or (o["kind"] == "static" and (a.get("owner") or "").replace("/", ".") != owner):
                continue
            if ev.startswith("PUT"):
                break  # 次の書き込みで値が置き換わる
            if fr == node["frame"] or fr in seen or len(out) >= 12:
                continue
            r = next((x for x in self._frame_ops(fr)["vars"] if x["kind"] in ("field", "static") and x["seq"] >= seq
                      and x["key"].rsplit(".", 1)[-1] == name), None)
            if r:
                seen.add(fr)
                out.append((self._node(nodes, fr, r["key"], r["seq"]), f"フィールド経由で {self._mlabel(fr)['mname']} が読む", "field"))
        return out

    def _children(self, nodes, nid):
        node = nodes[nid]
        if node["type"] != "var":
            return []
        out = []
        for o in self._span(node["frame"], node["key"], node["seq"]):
            if o["op"] == "read" and o.get("to"):
                out += self._follow(nodes, node["frame"], o["to"], o["line"])
        out += self._field_readers(nodes, node)
        return [(c, lab, kind) for c, lab, kind in out if c]

    def _parent(self, nodes, nid):
        """その値がどこから来たか（1段さかのぼる）"""
        node = nodes[nid]
        if node["type"] != "var":
            return None
        fid = node["frame"]
        o = next((o for o in self._frame_ops(fid)["vars"] if o["seq"] == node["seq"]), None)
        if o is None:
            return None
        src = o.get("from") or {}
        f = self._frame_ops(fid)
        if o["kind"] in ("param", "this"):
            if f["parent"] is None:
                return (self._leaf(nodes, "呼び出し元", "呼び出し元の記録が無い"), "呼び出し元から", "call")
            pf = self._frame_ops(f["parent"])
            call = next((c for c in pf["calls"] if c.get("frame") == fid), None)
            if call is None:
                return (self._leaf(nodes, self._mlabel(f["parent"])["mname"], "呼び出しの記録が無い", f["parent"]), "呼び出し元から", "call")
            params = [x for x in f["vars"] if x["kind"] == "param" and x["op"] == "init"]
            want = {"receiver": True} if o["kind"] == "this" else {"arg": params.index(o) if o in params else -1}
            rd = next((x for x in pf["vars"] if x["op"] == "read" and x.get("to") and x["to"].get("seq") == call["seq"]
                       and all(x["to"].get(k) == v for k, v in want.items())), None)
            how = "レシーバとして" if o["kind"] == "this" else f"引数{want['arg']}として"
            if rd:
                return (self._node(nodes, f["parent"], rd["key"], rd["seq"]), f"L{call['line']} {how} 渡される", "call")
            prod = next((c for c in pf["calls"] if (c.get("ret_to") or {}).get("seq") == call["seq"]
                         and all(c["ret_to"].get(k) == v for k, v in want.items())), None)
            if prod:
                return (self._ret_origin(nodes, f["parent"], prod), f"L{call['line']} {how} 渡される", "call")
            if want.get("arg") in call.get("arg_const", []):
                return (self._leaf(nodes, "定数", f"{self._mlabel(f['parent'])['mname']} の中の定数", f["parent"], call["seq"], o["value"]),
                        f"L{call['line']} {how} 渡される", "const")
            return (self._leaf(nodes, f"{self._mlabel(f['parent'])['mname']} の中の式", "変数を経由しない値（計算結果や定数など）",
                               f["parent"], call["seq"], o["value"]), f"L{call['line']} {how} 渡される", "call")
        if src.get("var"):
            rd = next((x for x in f["vars"] if x["seq"] == src["seq"]), None)
            return rd and (self._node(nodes, fid, rd["key"], rd["seq"]), f"L{o['line']} 代入", "assign")
        if src.get("call"):
            call = next((c for c in f["calls"] if c["seq"] == src["seq"]), None)
            return call and (self._ret_origin(nodes, fid, call), f"L{o['line']} 戻り値を受け取る", "return")
        if src.get("const"):
            return (self._leaf(nodes, "定数", "定数の読み込み", fid, o["seq"], o["value"]), f"L{o['line']}", "const")
        if "new" in src:
            t = (src.get("new") or "").rsplit(".", 1)[-1]
            return (self._leaf(nodes, f"new {t}", "ここで作られたオブジェクト", fid, o["seq"], o["value"]), f"L{o['line']} 作成", "const")
        if o["op"] == "read" and o["kind"] in ("field", "static"):
            return self._field_writer(nodes, node, o)
        return None

    def _ret_origin(self, nodes, fid, call):
        """呼び出し call の戻り値が、呼び出し先のどの変数から返されたか"""
        if call.get("frame") is None:
            return self._leaf(nodes, self._call_name(call), "記録対象外のメソッドの戻り値", fid, call["seq"], call.get("ret"))
        cf = self._frame_ops(call["frame"])
        rs = cf.get("ret_src") or {}
        if rs.get("read"):
            rd = next((x for x in cf["vars"] if x["seq"] == rs["read"]), None)
            if rd:
                return self._node(nodes, call["frame"], rd["key"], rd["seq"])
        if rs.get("call"):
            inner = next((c for c in cf["calls"] if c["seq"] == rs["call"]), None)
            if inner:
                return self._ret_origin(nodes, call["frame"], inner)
        return self._leaf(nodes, self._call_name(call), "戻り値（計算結果など）", call["frame"], call.get("end"), call.get("ret"))

    def _field_writer(self, nodes, node, o):
        """フィールドから読んだ値を、それより前に書き込んだ所"""
        name = o["key"].rsplit(".", 1)[-1]
        if o["kind"] == "field":
            f0 = self._frame_ops(node["frame"])
            this_id = next((pp["value"].get("id") for pp in f0["params"] if pp["name"] == "this"), None)
            target = o.get("target") or (this_id if o["key"].startswith("this.") else None)
            if not target:
                return None
            rows = self.q("""SELECT r.seqnum, r.frame, e.attr FROM records r JOIN event_types e ON e.id = r.et_id
                             WHERE r.obj_id = ? AND r.seqnum < ? AND e.event IN ('PUT_INSTANCE_FIELD', 'PUT_INSTANCE_FIELD_BEFORE_INITIALIZATION')
                             ORDER BY r.seqnum DESC LIMIT 500""", (target, o["seq"]))
        else:
            rows = self.q("""SELECT r.seqnum, r.frame, e.attr FROM records r JOIN event_types e ON e.id = r.et_id
                             WHERE e.event = 'PUT_STATIC_FIELD' AND r.seqnum < ? ORDER BY r.seqnum DESC LIMIT 2000""", (o["seq"],))
        for seq, fr, attr in rows:
            if json.loads(attr).get("name") != name:
                continue
            w = next((x for x in self._frame_ops(fr)["vars"] if x["kind"] in ("field", "static") and x["op"] == "write"
                      and x["seq"] >= seq and x["key"].rsplit(".", 1)[-1] == name), None)
            if w:
                return (self._node(nodes, fr, w["key"], w["seq"]), f"フィールド経由（{self._mlabel(fr)['mname']} で書き込み）", "field")
            break
        return (self._leaf(nodes, "フィールド", "書き込みが記録に無い", node["frame"], o["seq"], o["value"]), "フィールドから読む", "field")

    def valueflow(self, p):
        fid, seq = int(p["frame"]), int(p["seq"])
        o = next((x for x in self._frame_ops(fid)["vars"] if x["seq"] == seq), None)
        if o is None:
            raise KeyError(f"フレーム {fid} に seqnum {seq} の変数操作は無い")
        nodes = {}
        root = self._node(nodes, fid, o["key"], seq)
        # 上流：出どころを1段ずつさかのぼる
        up, cur, seen = [], root, {root}
        while len(up) < 30:
            par = self._parent(nodes, cur)
            if not par or not par[0] or par[0] in seen:
                break
            up.append({"node": par[0], "label": par[1], "kind": par[2], "to": cur})
            seen.add(par[0])
            cur = par[0]
        # 下流：渡し先を幅優先でたどる
        edges, queue, visited, truncated = [], [(root, 0)], {root}, False
        while queue:
            nid, depth = queue.pop(0)
            if depth >= 25:
                continue
            for c, lab, kind in self._children(nodes, nid):
                edges.append({"from": nid, "to": c, "label": lab, "kind": kind})
                if c not in visited:
                    visited.add(c)
                    if len(visited) >= self.MAX_FLOW_NODES:
                        truncated = True
                        queue = []
                        break
                    queue.append((c, depth + 1))
        if self.src is not None:
            fname = lambda fid: self.q("SELECT m.filename FROM frames f JOIN methods m ON m.id = f.method_id WHERE f.id = ?", (fid,))[0][0]
            for n in nodes.values():
                if n.get("frame") is not None and n.get("line"):
                    n["code"] = self._code(fname(n["frame"]), n["line"])
            for e in edges + up:
                src_node = nodes[e["from"] if "from" in e else e["node"]]
                mm = re.match(r"L(\d+)", e["label"])
                if mm and src_node.get("frame") is not None:
                    e["code"] = self._code(fname(src_node["frame"]), int(mm.group(1)))
        return {"root": root, "nodes": nodes, "up": list(reversed(up)), "edges": edges, "truncated": truncated}


    # ---- ソースコード ----
    def _src_key(self, filename):
        import sources
        return sources.SourceIndex.key_of(filename)

    def _src_for(self, filename):
        """トレースの filename に対応するソース（無ければ None）。行番号の一致率で版の食い違いも見る"""
        if self.src is None or not filename:
            return None
        key = self._src_key(filename)
        with self.cache_lock:
            if key in self.src_cache:
                return self.src_cache[key]
        lines = [r[0] for r in self.q("""SELECT DISTINCT e.line FROM event_types e JOIN methods m ON m.id = e.method_id
                                         WHERE m.filename = ? OR m.filename LIKE ?""", (key, key + "$%"))]
        src, rate = self.src.match(key, lines)
        rec = None if src is None else {"key": key, "path": self.src.rel(src["path"]), "src": src, "rate": rate}
        with self.cache_lock:
            self.src_cache[key] = rec
        return rec

    def _code(self, filename, line):
        s = self._src_for(filename)
        if not s or not line or line < 1 or line > len(s["src"]["lines"]):
            return None
        return s["src"]["lines"][line - 1].strip()

    def _sources_summary(self):
        if self.src is None:
            return None
        files = sorted({self._src_key(r[0]) for r in self.q("SELECT DISTINCT filename FROM methods") if r[0]})
        matched, missing = [], []
        for k in files:
            s = self._src_for(k)
            if s:
                n = self.q("""SELECT COUNT(DISTINCT e.line), SUM(e.record), SUM(e.freq) FROM event_types e JOIN methods m ON m.id = e.method_id
                              WHERE m.filename = ? OR m.filename LIKE ?""", (k, k + "$%"))[0]
                matched.append({"file": k, "path": s["path"], "rate": s["rate"], "lines": n[0], "records": n[1], "freq": n[2]})
            else:
                missing.append(k)
        return {"roots": self.src.roots, "n_java": self.src.n_files, "matched": matched,
                "missing": len(missing), "missing_sample": missing[:12]}

    def _frame_source(self, f):
        """実行画面に出すソース：このメソッドの宣言から最後の行まで"""
        m = f["method"]
        fn = self.q("SELECT filename FROM methods WHERE id = ?", (m["id"],))[0][0]
        s = self._src_for(fn)
        if not s:
            return None
        lines = s["src"]["lines"]
        lo, hi = self.q("SELECT MIN(line), MAX(line) FROM event_types WHERE method_id = ? AND line > 0", (m["id"],))[0]
        if lo is None:
            return None
        # 宣言の行を上へ探す（コンストラクタはクラス名、static 初期化子は static）
        name = m["mname"]
        if name == "<init>":
            name = m["cname"].rsplit(".", 1)[-1].rsplit("$", 1)[-1]
        start = lo
        for i in range(lo, max(lo - 40, 1) - 1, -1):
            t = lines[i - 1]
            if (name == "<clinit>" and re.search(r"\bstatic\b", t)) or re.search(r"\b" + re.escape(name) + r"\s*\(", t):
                start = i
                break
        end = hi
        for i in range(hi + 1, min(hi + 4, len(lines)) + 1):
            if lines[i - 1].strip().startswith("}"):
                end = i
                break
        return {"file": s["key"], "path": s["path"], "rate": s["rate"], "start": start, "end": end,
                "lines": lines[start - 1:end], "code": sorted(l for l in s["src"]["code"] if start <= l <= end)}

    def source(self, p):
        s = self._src_for(p["file"])
        if not s:
            raise KeyError(f"{p['file']} のソースが見つからない")
        key = s["key"]
        stats = {}
        for line, et, event, freq, rec in self.q("""SELECT e.line, e.id, e.event, e.freq, e.record FROM event_types e
                                                    JOIN methods m ON m.id = e.method_id
                                                    WHERE m.filename = ? OR m.filename LIKE ?""", (key, key + "$%")):
            st = stats.setdefault(line, {"types": 0, "freq": 0, "record": 0, "lost": 0})
            st["types"] += 1; st["freq"] += freq or 0; st["record"] += rec or 0
            if not rec:
                st["lost"] += 1
        methods = [{"id": i, "cname": c, "mname": n, "mdesc": d, "first": a, "last": b, "frames": nf}
                   for i, c, n, d, a, b, nf in self.q("""SELECT m.id, m.cname, m.mname, m.mdesc, MIN(e.line), MAX(e.line),
                                                            (SELECT COUNT(*) FROM frames f WHERE f.method_id = m.id)
                                                     FROM methods m JOIN event_types e ON e.method_id = m.id
                                                     WHERE m.filename = ? OR m.filename LIKE ? GROUP BY m.id ORDER BY MIN(e.line)""",
                                                  (key, key + "$%"))]
        return {"file": key, "path": s["path"], "rate": s["rate"], "lines": s["src"]["lines"],
                "code": sorted(s["src"]["code"]), "stats": stats, "methods": methods}

    def srcline(self, p):
        key, line = self._src_key(p["file"]), int(p["line"])
        types = [self._type_row(r) for r in self.q(
            f"""SELECT {", ".join("e." + c.strip() for c in self.TYPE_COLS.split(","))} FROM event_types e
                JOIN methods m ON m.id = e.method_id WHERE (m.filename = ? OR m.filename LIKE ?) AND e.line = ?
                ORDER BY e.inst""", (key, key + "$%", line))]
        frames = [{"frame": fr, "seq": sq, "cname": c, "mname": n} for fr, sq, c, n in self.q(
            """SELECT r.frame, MIN(r.seqnum), m.cname, m.mname FROM records r JOIN event_types e ON e.id = r.et_id
               JOIN methods m ON m.id = e.method_id WHERE (m.filename = ? OR m.filename LIKE ?) AND e.line = ?
               GROUP BY r.frame ORDER BY MIN(r.seqnum) LIMIT 200""", (key, key + "$%", line))]
        return {"file": key, "line": line, "code": self._code(key, line), "types": types, "frames": frames}

    # ---- チェック ----
    def checks(self, p):
        out = []
        for code, sev, title, n in self.q("SELECT code, severity, title, count FROM check_results ORDER BY ord"):
            items = [{"et": et, "message": msg} for et, msg in self.q(
                "SELECT et_id, message FROM issues WHERE code = ? ORDER BY id", (code,))]
            out.append({"code": code, "severity": sev, "title": title, "count": n, "items": items})
        return out


ROUTES = {"summary", "classes", "methods", "types", "type", "records", "timeline", "object", "checks",
          "frame", "frames", "valueflow", "source", "srcline"}


def make_handler(api):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, body, ctype):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            u = urlparse(self.path)
            if u.path.startswith("/api/"):
                name = u.path[5:]
                params = {k: v[-1] for k, v in parse_qs(u.query).items()}
                if name not in ROUTES:
                    return self._send(404, b'{"error":"not found"}', "application/json")
                try:
                    data = getattr(api, name)(params)
                    body = json.dumps(data, ensure_ascii=False).encode("utf-8")
                    return self._send(200, body, "application/json; charset=utf-8")
                except (KeyError, ValueError) as e:
                    body = json.dumps({"error": str(e)}, ensure_ascii=False).encode()
                    return self._send(400, body, "application/json; charset=utf-8")
            path = "index.html" if u.path in ("/", "") else u.path.lstrip("/")
            full = os.path.normpath(os.path.join(STATIC, path))
            if not full.startswith(STATIC) or not os.path.isfile(full):
                return self._send(404, b"not found", "text/plain")
            with open(full, "rb") as f:
                self._send(200, f.read(), MIME.get(os.path.splitext(full)[1], "application/octet-stream"))
    return Handler


def serve(db_path, host, port, src_index=None):
    api = Api(db_path, src_index)
    for p in range(port, port + 20):
        try:
            httpd = ThreadingHTTPServer((host, p), make_handler(api))
            return httpd, p
        except OSError:
            continue
    raise OSError(f"ポート {port}〜{port + 19} がすべて使用中")
