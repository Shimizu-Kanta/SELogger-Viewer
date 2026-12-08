"""索引作成の後半：記録を seqnum 順にたどり、呼び出しフレームと配列操作を復元する。

形式（v1・promet-byte）には依存しない。records_raw を読んで、フレーム番号と深さを付けた records を作る。

フレーム復元の考え方:
  スレッドごとにコールスタックを持ち、METHOD_ENTRY で積み、METHOD_*_EXIT で降ろす。
  削減後のトレースでは入口や出口の記録が欠けるので、次のように推定する。
  - スタック上の下の方に同じメソッドのフレームがあれば、その上のフレームは出口が欠けたとみなして降ろす
  - どこにも無ければ、入口が欠けたフレームを新しく作る（推定フレーム）。直前の記録が CALL なら
    その呼び出し先、そうでなければ出口が欠けたフレームを降ろしながら置き場所を探す
  完全保存のトレースでは推定は起きず、実行時のコールスタックと一致する。
"""
EXIT_EVENTS = {"METHOD_NORMAL_EXIT", "METHOD_EXCEPTIONAL_EXIT"}
CALL_EVENTS = {"CALL", "CALL_PARAM"}

FRAME_SCHEMA = """
CREATE TABLE records(
  et_id INTEGER, idx INTEGER, seqnum INTEGER, thread INTEGER,
  vkind INTEGER, prim TEXT, obj_id TEXT, frame INTEGER, depth INTEGER);
CREATE TABLE frames(
  id INTEGER PRIMARY KEY, thread INTEGER, method_id INTEGER, parent INTEGER, depth INTEGER,
  start_seq INTEGER, end_seq INTEGER, entry_seq INTEGER, exit_seq INTEGER, exit_kind TEXT,
  call_seq INTEGER, n_rec INTEGER);
CREATE TABLE array_ops(
  array_id TEXT, seqnum INTEGER, thread INTEGER, frame INTEGER, op TEXT, idx INTEGER,
  vkind INTEGER, prim TEXT, obj_id TEXT, length INTEGER);
"""
FRAME_INDEXES = """
CREATE INDEX rec_seq ON records(seqnum);
CREATE INDEX rec_et ON records(et_id, idx);
CREATE INDEX rec_obj ON records(obj_id);
CREATE INDEX rec_frame ON records(frame, seqnum);
CREATE INDEX fr_parent ON frames(parent, start_seq);
CREATE INDEX fr_method ON frames(method_id, start_seq);
CREATE INDEX ao_array ON array_ops(array_id, seqnum);
CREATE INDEX ao_frame ON array_ops(frame, seqnum);
"""


class Frame:
    __slots__ = ("id", "thread", "method", "parent", "depth", "start", "end", "entry",
                 "exit", "exit_kind", "call_seq", "n", "last_call", "last_event")

    def __init__(self, fid, thread, method, parent, depth, seq, entry):
        self.id, self.thread, self.method = fid, thread, method
        self.parent, self.depth = parent, depth
        self.start = self.end = seq
        self.entry = seq if entry else None
        self.exit = self.exit_kind = None
        self.call_seq = None
        self.n = 0
        self.last_call = None
        self.last_event = None

    def row(self):
        return (self.id, self.thread, self.method, self.parent.id if self.parent else None, self.depth,
                self.start, self.end, self.entry, self.exit, self.exit_kind, self.call_seq, self.n)


def analyze(con, log=print):
    con.executescript(FRAME_SCHEMA)
    log("  呼び出しフレームと配列操作を復元中…")
    cur = con.execute("""SELECT r.et_id, r.idx, r.seqnum, r.thread, r.vkind, r.prim, r.obj_id,
                                e.method_id, e.event
                         FROM records_raw r JOIN event_types e ON e.id = r.et_id
                         ORDER BY r.seqnum, r.thread""")
    stacks = {}       # thread → [Frame]
    pend = {}         # thread → 配列操作の組み立て途中 dict
    out_rec, out_fr, out_ao = [], [], []
    next_id = 0

    def close(f):
        out_fr.append(f.row())

    def flush_pending(th):
        p = pend.pop(th, None)
        if p and p["op"] in ("store", "load"):
            out_ao.append((p["arr"], p["seq"], th, p["frame"], p["op"], p.get("idx"), None, None, None, None))

    for et, idx, seq, th, vk, prim, oid, mid, ev in cur:
        st = stacks.setdefault(th, [])
        if ev == "METHOD_ENTRY":
            parent = st[-1] if st else None
            f = Frame(next_id, th, mid, parent, len(st), seq, True)
            next_id += 1
            if parent is not None and parent.last_event in CALL_EVENTS:
                f.call_seq = parent.last_call
            st.append(f)
        else:
            f = None
            for i in range(len(st) - 1, -1, -1):
                if st[i].method == mid:
                    f = st[i]
                    for g in st[i + 1:]:
                        close(g)        # 出口が欠けたフレーム
                    del st[i + 1:]
                    break
            if f is None:
                # 入口が欠けたフレームを推定して作る
                while st and st[-1].last_event not in CALL_EVENTS and st[-1].entry is None:
                    close(st.pop())
                parent = st[-1] if st else None
                f = Frame(next_id, th, mid, parent, len(st), seq, False)
                next_id += 1
                if parent is not None and parent.last_event in CALL_EVENTS:
                    f.call_seq = parent.last_call
                st.append(f)
        f.end = seq
        f.n += 1
        f.last_event = ev
        if ev == "CALL":
            f.last_call = seq
        out_rec.append((et, idx, seq, th, vk, prim, oid, f.id, f.depth))
        if ev in EXIT_EVENTS and st and st[-1] is f:
            f.exit = seq
            f.exit_kind = "normal" if ev == "METHOD_NORMAL_EXIT" else "exception"
            close(st.pop())

        # ---- 配列操作の組み立て（ARRAY_STORE → _INDEX → _VALUE は連続した seqnum で出る）----
        p = pend.get(th)
        if p and not (seq == p["next"] and ev == p["expect"]):
            flush_pending(th)
            p = None
        if ev == "ARRAY_STORE" and vk == 2:
            pend[th] = {"op": "store", "arr": oid, "seq": seq, "frame": f.id, "next": seq + 1, "expect": "ARRAY_STORE_INDEX"}
        elif ev == "ARRAY_LOAD" and vk == 2:
            pend[th] = {"op": "load", "arr": oid, "seq": seq, "frame": f.id, "next": seq + 1, "expect": "ARRAY_LOAD_INDEX"}
        elif ev == "ARRAY_LENGTH" and vk == 2:
            pend[th] = {"op": "length", "arr": oid, "seq": seq, "frame": f.id, "next": seq + 1, "expect": "ARRAY_LENGTH_RESULT"}
        elif ev == "NEW_ARRAY":
            pend[th] = {"op": "new", "len": prim, "seq": seq, "frame": f.id, "next": seq + 1, "expect": "NEW_ARRAY_RESULT"}
        elif p and ev in ("ARRAY_STORE_INDEX", "ARRAY_LOAD_INDEX"):
            p["idx"] = int(float(prim)) if prim is not None else None
            p["next"] = seq + 1
            p["expect"] = "ARRAY_STORE_VALUE" if ev == "ARRAY_STORE_INDEX" else "ARRAY_LOAD_RESULT"
        elif p and ev in ("ARRAY_STORE_VALUE", "ARRAY_LOAD_RESULT"):
            out_ao.append((p["arr"], p["seq"], th, p["frame"], p["op"], p.get("idx"), vk, prim, oid, None))
            pend.pop(th)
        elif p and ev == "ARRAY_LENGTH_RESULT":
            out_ao.append((p["arr"], p["seq"], th, p["frame"], "length", None, None, None, None, int(float(prim))))
            pend.pop(th)
        elif ev == "NEW_ARRAY_RESULT" and vk == 2:
            n = int(float(p["len"])) if p and p.get("len") is not None else None
            out_ao.append((oid, seq, th, f.id, "new", None, None, None, None, n))
            pend.pop(th, None)

        if len(out_rec) >= 200_000:
            con.executemany("INSERT INTO records VALUES(?,?,?,?,?,?,?,?,?)", out_rec)
            con.executemany("INSERT INTO frames VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", out_fr)
            con.executemany("INSERT INTO array_ops VALUES(?,?,?,?,?,?,?,?,?,?)", out_ao)
            out_rec.clear(); out_fr.clear(); out_ao.clear()

    for th in list(pend):
        flush_pending(th)
    for st in stacks.values():
        for f in st:
            close(f)
    con.executemany("INSERT INTO records VALUES(?,?,?,?,?,?,?,?,?)", out_rec)
    con.executemany("INSERT INTO frames VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", out_fr)
    con.executemany("INSERT INTO array_ops VALUES(?,?,?,?,?,?,?,?,?,?)", out_ao)
    con.execute("DROP TABLE records_raw")
    log("  索引を作成中…")
    con.executescript(FRAME_INDEXES)
    return next_id
