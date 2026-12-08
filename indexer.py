"""共通形式のイベント種類を受け取り、SQLiteの索引を作る。形式（v1・promet-byte）には依存しない。"""
import hashlib
import json
import os
import sqlite3
import time

import analysis
import loaders

SCHEMA_VERSION = "4"
MAX_ISSUES_PER_CHECK = 500  # 1つのチェックで保存する個別の指摘の上限（件数は全部数える）

PRIMITIVES = {"int", "long", "short", "byte", "char", "boolean", "float", "double"}

SCHEMA = """
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE methods(
  id INTEGER PRIMARY KEY, loaded_from TEXT, filename TEXT, cname TEXT,
  mname TEXT, mdesc TEXT, mhash TEXT, ref INTEGER);
CREATE TABLE event_types(
  id INTEGER PRIMARY KEY, method_id INTEGER, line INTEGER, inst INTEGER, event TEXT,
  attr TEXT, valuetype TEXT, vclass TEXT, freq INTEGER, record INTEGER, raw_bytes INTEGER, rec_bytes INTEGER);
CREATE TABLE records_raw(
  et_id INTEGER, idx INTEGER, seqnum INTEGER, thread INTEGER,
  vkind INTEGER, prim TEXT, obj_id TEXT);
CREATE TABLE objects(id TEXT PRIMARY KEY, type TEXT, str TEXT);
CREATE TABLE issues(id INTEGER PRIMARY KEY, code TEXT, et_id INTEGER, message TEXT);
CREATE TABLE check_results(code TEXT PRIMARY KEY, severity TEXT, title TEXT, count INTEGER, ord INTEGER);
"""

# 値の種類（records.vkind）
V_PRIM, V_NULL, V_OBJ = 0, 1, 2

CHECKS = [
    # code, severity, title
    ("freq_lt_record", "error", "freq ≧ record になっていないイベント種類"),
    ("length_mismatch", "error", "value・seqnum・thread の長さが record と一致しないイベント種類"),
    ("seqnum_dup", "error", "複数の記録に同じ seqnum が付いている"),
    ("seqnum_order", "warning", "イベント種類の中で seqnum が昇順に並んでいない"),
    ("object_id_conflict", "warning", "同じオブジェクトidに別の型・文字列が付いている"),
    ("value_type_mismatch", "warning", "valuetype と実際の値の形が合わない"),
    ("method_ref_missing", "error", "m の参照先が methods 一覧に無いイベント種類"),
    ("object_ref_missing", "error", "value の id が objects 一覧に無い記録"),
    ("over_budget", "error", "ファイルサイズが容量 B を超えている"),
    ("lost_types", "info", "記録が1件も残っていないイベント種類（record = 0）"),
    ("unused_methods", "info", "methods 一覧にあるが、どのイベント種類からも参照されないメソッド"),
    ("unused_objects", "info", "objects 一覧にあるが、どの記録からも参照されないオブジェクト"),
]


def cache_path(trace_path, cache_dir):
    key = hashlib.sha1(os.path.abspath(trace_path).encode()).hexdigest()[:16]
    base = os.path.basename(trace_path)[:60]
    return os.path.join(cache_dir, f"{base}.{key}.sqlite")


def _stamp(trace_path):
    st = os.stat(trace_path)
    return f"{st.st_size}:{int(st.st_mtime)}:{SCHEMA_VERSION}"


def is_fresh(db_path, trace_path):
    if not os.path.exists(db_path):
        return False
    try:
        con = sqlite3.connect(db_path)
        row = con.execute("SELECT value FROM meta WHERE key='stamp'").fetchone()
        done = con.execute("SELECT value FROM meta WHERE key='complete'").fetchone()
        con.close()
        return bool(row and done and row[0] == _stamp(trace_path))
    except sqlite3.Error:
        return False


def _value_shape_ok(valuetype, v):
    if valuetype == "void":
        return isinstance(v, (int, float)) and not isinstance(v, bool)
    if valuetype == "boolean":
        return isinstance(v, (bool, int))
    if valuetype in PRIMITIVES:
        return isinstance(v, (int, float)) and not isinstance(v, bool) or (valuetype == "char" and isinstance(v, str))
    return v is None or isinstance(v, dict) and "id" in v


def build(trace_path, db_path, budget=None, log=print):
    """budget を省略すると、ファイルのヘッダにある capacity を容量 B として使う。"""
    t0 = time.time()
    trace = loaders.open_trace(trace_path)
    budget_source = "--budget" if budget is not None else None
    os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
    tmp = db_path + ".building"
    if os.path.exists(tmp):
        os.remove(tmp)
    con = sqlite3.connect(tmp)
    con.executescript("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;" + SCHEMA)

    methods = {}          # メソッド情報のタプル → id
    objects = {}          # オブジェクトid → (type, str) のハッシュ（衝突検出用）
    counts = {c[0]: 0 for c in CHECKS}

    def issue(code, et_id, msg):
        counts[code] += 1
        if counts[code] <= MAX_ISSUES_PER_CHECK:
            con.execute("INSERT INTO issues(code, et_id, message) VALUES(?,?,?)", (code, et_id, msg))

    rec_rows, obj_rows = [], []
    n_types = n_records = 0
    last_log = time.time()

    for ev in trace.events():
        m = ev["method"]
        mkey = tuple(m.get(k) for k in loaders.METHOD_KEYS) + (m.get("ref"),)
        mid = methods.get(mkey)
        if mid is None:
            mid = methods[mkey] = len(methods)
            con.execute("INSERT INTO methods VALUES(?,?,?,?,?,?,?,?)", (mid, *mkey))
        et = ev["index"]

        has_str = has_obj = False
        prev_seq = None
        bad_shape = 0
        for i, (v, seq, th) in enumerate(ev["records"]):
            if isinstance(v, dict):
                oid = str(v.get("id"))
                has_obj = True
                if "str" in v:
                    has_str = True
                sig = hash((v.get("type"), v.get("str")))
                known = objects.get(oid)
                if known is None:
                    objects[oid] = sig
                    obj_rows.append((oid, v.get("type"), v.get("str")))
                elif known != sig:
                    issue("object_id_conflict", et,
                          f"id {oid} に別の内容が付いている（型 {v.get('type')}、seqnum {seq}）")
                rec_rows.append((et, i, seq, th, V_OBJ, None, oid))
            elif v is None:
                has_obj = True
                rec_rows.append((et, i, seq, th, V_NULL, None, None))
            else:
                rec_rows.append((et, i, seq, th, V_PRIM, json.dumps(v), None))
            if not _value_shape_ok(ev["valuetype"], v):
                bad_shape += 1
            if prev_seq is not None and seq < prev_seq:
                issue("seqnum_order", et, f"{i}件目で seqnum が {prev_seq} → {seq} と戻っている")
            prev_seq = seq

        vt = ev["valuetype"]
        if vt == "void":
            vclass = "void"
        elif vt in PRIMITIVES:
            vclass = "primitive"
        else:
            vclass = "string" if has_str else "object"

        con.execute("INSERT INTO event_types VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (et, mid, ev["line"], ev["inst"], ev["event"],
                     json.dumps(ev["attr"], ensure_ascii=False), vt, vclass,
                     ev["freq"], ev["record"], ev["raw_bytes"], ev["rec_bytes"]))

        if ev["missing_method"]:
            issue("method_ref_missing", et, f"m={m.get('ref')} が methods 一覧に無い")
        for oid in dict.fromkeys(ev["missing_objects"]):
            n = ev["missing_objects"].count(oid)
            issue("object_ref_missing", et, f"id {oid} が objects 一覧に無い（{n} 件の記録）")

        if ev["freq"] is not None and ev["record"] is not None and ev["freq"] < ev["record"]:
            issue("freq_lt_record", et, f"freq {ev['freq']} < record {ev['record']}")
        lv, ls, lt = ev["lengths"]
        if not (lv == ls == lt == ev["record"]):
            issue("length_mismatch", et,
                  f"record {ev['record']} に対して value {lv}・seqnum {ls}・thread {lt}")
        if bad_shape:
            issue("value_type_mismatch", et, f"valuetype {vt} に合わない値が {bad_shape} 件")
        if ev["record"] == 0:
            issue("lost_types", et, f"{ev['event']}（freq {ev['freq']}）の記録が残っていない")

        n_types += 1
        n_records += len(ev["records"])
        if len(rec_rows) >= 200_000:
            con.executemany("INSERT INTO records_raw VALUES(?,?,?,?,?,?,?)", rec_rows)
            con.executemany("INSERT INTO objects VALUES(?,?,?)", obj_rows)
            rec_rows.clear(); obj_rows.clear()
        if time.time() - last_log > 5:
            log(f"  読み込み中… {n_types:,} 種類 / {n_records:,} 件")
            last_log = time.time()

    con.executemany("INSERT INTO records_raw VALUES(?,?,?,?,?,?,?)", rec_rows)
    con.executemany("INSERT INTO objects VALUES(?,?,?)", obj_rows)
    n_frames = analysis.analyze(con, log)

    # 全体にまたがるチェック
    for seq, c in con.execute(
            "SELECT seqnum, COUNT(*) FROM records GROUP BY seqnum HAVING COUNT(*) > 1").fetchall():
        ets = [r[0] for r in con.execute("SELECT et_id FROM records WHERE seqnum=? LIMIT 5", (seq,))]
        issue("seqnum_dup", ets[0], f"seqnum {seq} が {c} 件（イベント種類 {', '.join(map(str, ets))}）")
    size = os.path.getsize(trace_path)
    if budget is None and trace.capacity is not None:  # capacity はファイルを読み終えてから確定する
        budget, budget_source = trace.capacity, "capacity"
    if budget is not None and size > budget:
        issue("over_budget", None, f"ファイルサイズ {size:,} B が容量 {budget:,} B を {size - budget:,} B 超えている")
    st = trace.stats
    for ref in st["unused_methods"]:
        issue("unused_methods", None, f"m={ref} はどこからも参照されていない")
    for oid in st["unused_objects"] if trace.compress["objects"] else []:
        issue("unused_objects", None, f"id {oid} はどこからも参照されていない")

    # 形式に関係のないチェックだけを出す
    skip = set()
    if budget is None:
        skip.add("over_budget")
    if not st["methods_listed"] and not counts["method_ref_missing"]:
        skip |= {"method_ref_missing", "unused_methods"}
    if not trace.compress["objects"] and not st["objects_listed"]:
        skip |= {"object_ref_missing", "unused_objects"}
    for i, (code, sev, title) in enumerate(CHECKS):
        if code in skip:
            continue
        con.execute("INSERT INTO check_results VALUES(?,?,?,?,?)", (code, sev, title, counts[code], i))

    threads = [r[0] for r in con.execute("SELECT DISTINCT thread FROM records ORDER BY thread")]
    smin, smax = con.execute("SELECT MIN(seqnum), MAX(seqnum) FROM records").fetchone()
    meta = {
        "stamp": _stamp(trace_path), "source": os.path.abspath(trace_path),
        "format": trace.format, "version": trace.version, "format_label": trace.label(),
        "compress": json.dumps(trace.compress), "header": json.dumps(trace.header, ensure_ascii=False),
        "file_size": size, "budget": budget, "budget_source": budget_source,
        "methods_bytes": st["methods_bytes"], "objects_bytes": st["objects_bytes"],
        "methods_listed": st["methods_listed"], "objects_listed": st["objects_listed"],
        "n_types": n_types, "n_records": n_records, "n_methods": len(methods),
        "n_objects": len(objects), "n_frames": n_frames,
        "n_inferred": con.execute("SELECT COUNT(*) FROM frames WHERE entry_seq IS NULL").fetchone()[0],
        "max_depth": con.execute("SELECT MAX(depth) FROM frames").fetchone()[0], "threads": json.dumps(threads),
        "seq_min": smin, "seq_max": smax, "built_sec": round(time.time() - t0, 1),
        "complete": 1,
    }
    con.executemany("INSERT INTO meta VALUES(?,?)", [(k, str(v) if not isinstance(v, str) else v)
                                                    for k, v in meta.items()])
    con.commit()
    con.close()
    os.replace(tmp, db_path)
    log(f"  完了：{n_types:,} 種類 / {n_records:,} 件（{meta['built_sec']} 秒）")
