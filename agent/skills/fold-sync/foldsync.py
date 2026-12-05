#!/usr/bin/env python3
"""Fold Money (MCP) -> GnuCash reconciliation helper.

Stdlib only, no third-party packages. Run it with:

    uv run --no-project python scripts/foldsync.py <command> [options]

The mapping (book path, bank accounts, roles, labels) lives in a fenced ```json fold-sync-config
block inside SKILL.md beside this script. One file, nothing gitignored.

Commands
    bootstrap                     print a starter config block, with roles pre-filled from the book
    info [--tree]                 show the resolved config and the accounts it points at
    show  --account ROLE          last N entries of one account, with their splits
    dump  --account ROLE [--since YYYY-MM-DD] [--out FILE]
    diff  --account ROLE --fold FILE   reconcile a Fold export against the book
    apply --spec FILE [--dry-run]      insert confirmed entries

`--account` takes a role name from the config (`checking`, `savings`, ...).

`fold.json` (the Fold export) is what the agent builds from the MCP tool: a JSON array of
rows [utc_timestamp, "DEBIT"|"CREDIT", amount, merchant, category, narration], where
`amount` is always a positive magnitude and `type` gives the direction.
"""
import argparse
import datetime as dt
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL = os.path.join(HERE, "SKILL.md")
CONFIG_FENCE = "```json fold-sync-config"
BOOK_DEFAULT = "main.gnucash"

TZ_OFFSET = 5 * 3600 + 30 * 60      # local timezone offset in seconds (IST default)
POST_TIME = "10:59:00"              # house convention: every entry is posted at this time
EPOCH = "1970-01-01 00:00:00"

DEFAULT_LABELS = {
    "upi_lite": "UPI Lite Spend",
    "cashback": "cashback",
    "cashback_refund": "refund",
    "interest": "interest",
    "cc_bill": "Credit Card Bill Payment",
    "transfer": "to {role}",
    "reimbursement": "reimbursements from {who}",
    "payout": "Payout to bank - {who}",
}


# --------------------------------------------------------------------- config
def read_config_text(path):
    """A config is plain JSON, or a ```json fold-sync-config fence inside SKILL.md."""
    text = open(path, encoding="utf-8").read()
    if not path.lower().endswith((".md", ".markdown")):
        return text
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if line.strip().startswith(CONFIG_FENCE):
            body = []
            for nxt in lines[i + 1:]:
                if nxt.strip() == "```":
                    return "\n".join(body)
                body.append(nxt)
            break
    sys.exit(f"{path}: no ```json fold-sync-config block found")


def find_config(explicit=None):
    for cand in (explicit, SKILL):
        if cand and os.path.exists(cand):
            return os.path.abspath(cand)
    sys.exit("no config found: put a ```json fold-sync-config block in SKILL.md, or pass --config")


def load_config(explicit=None):
    path = find_config(explicit)
    cfg = json.loads(read_config_text(path))
    cfg.setdefault("labels", {})
    cfg["labels"] = {**DEFAULT_LABELS, **cfg["labels"]}
    cfg["_path"] = path
    book = cfg.get("book", BOOK_DEFAULT)
    if not os.path.isabs(book):
        cand = os.path.join(os.path.dirname(path), book)
        book = cand if os.path.exists(cand) else os.path.join(os.getcwd(), book)
    cfg["book"] = book
    return cfg


# ----------------------------------------------------------------------- book
class Book:
    def __init__(self, path, ro=True):
        if not os.path.exists(path):
            sys.exit(f"book not found: {path}")
        self.path = path
        self.c = sqlite3.connect(f"file:{path}?mode={'ro' if ro else 'rw'}", uri=True)
        self.c.row_factory = sqlite3.Row
        self.paths = {}     # "Assets/Banks/X" -> guid
        self.acc = {}
        for r in self.c.execute("select * from accounts"):
            self.acc[r["guid"]] = dict(r)
        for g, a in self.acc.items():
            if a["account_type"] == "ROOT":
                for k, child in self.acc.items():
                    if child["parent_guid"] == g:
                        self._walk(k, "")
        self.names = {g: a["name"] for g, a in self.acc.items()}

    def _walk(self, g, prefix):
        a = self.acc[g]
        p = f"{prefix}/{a['name']}" if prefix else a["name"]
        self.paths[p] = g
        for k, child in self.acc.items():
            if child["parent_guid"] == g:
                self._walk(k, p)

    def tree(self):
        out = []
        for p in sorted(self.paths):
            a = self.acc[self.paths[p]]
            flag = " (placeholder)" if a["placeholder"] else ""
            out.append(f"{p}  [{a['account_type']}]{flag}")
        return "\n".join(out)

    def guid(self, path_or_role, cfg):
        if path_or_role in cfg.get("accounts", {}):
            path = cfg["accounts"][path_or_role]["gnucash"]
        elif path_or_role in cfg.get("roles", {}):
            path = cfg["roles"][path_or_role]
        else:
            path = path_or_role
        if path in self.paths:
            return self.paths[path]
        hits = [p for p in self.paths if p == path or p.endswith("/" + path)]
        if len(hits) == 1:
            return self.paths[hits[0]]
        sys.exit(f"cannot resolve account {path!r}" + (f" (ambiguous: {hits})" if hits else ""))

    def name_of(self, guid):
        return self.paths_from_guid.get(guid, self.names.get(guid, guid))

    @property
    def paths_from_guid(self):
        return {g: p for p, g in self.paths.items()}

    def unbalanced(self):
        return self.c.execute("""select t.guid, t.description, sum(s.value_num*1.0/s.value_denom) tot
                                 from transactions t join splits s on s.tx_guid=t.guid
                                 group by t.guid having abs(tot) > 0.001""").fetchall()


def check_closed():
    try:
        out = subprocess.run(["tasklist"], capture_output=True, text=True).stdout.lower()
    except Exception:
        return
    if "gnucash.exe" in out:
        sys.exit("GnuCash is running — close it before writing to the book.")


# --------------------------------------------------------------------- utils
def ist_date(utc):
    return (dt.datetime.strptime(utc, "%Y-%m-%dT%H:%M:%SZ") + dt.timedelta(seconds=TZ_OFFSET)).date().isoformat()


def shift(date, days):
    return (dt.date.fromisoformat(date) + dt.timedelta(days=days)).isoformat()


def bank_rows(book, guid, since):
    return [[r["post_date"][:10], r["description"], round(r["qty"], 2)]
            for r in book.c.execute("""select t.post_date, t.description,
                                              s.quantity_num*1.0/s.quantity_denom qty
                                       from transactions t join splits s on s.tx_guid=t.guid
                                       where s.account_guid=? and t.post_date >= ?
                                       order by t.post_date""", (guid, since))]


# ---------------------------------------------------------------- suggestions
def other_account(cfg, role):
    names = [r for r in cfg.get("accounts", {}) if r != role]
    return names[0] if len(names) == 1 else None


def classify(cfg, role, it):
    """Return (rule, description, counter_role_or_path, confidence)."""
    typ, amt, cat, narr = it["type"], it["amt"], (it["cat"] or "").lower(), (it["narr"] or "")
    n, L = narr.upper(), cfg["labels"]
    is_credit = amt > 0

    if "UPI-LITE" in n and "ADD MONEY" in n:
        return "upi_lite", L["upi_lite"], "expense_upi_lite", "high"
    if "INTEREST" in cat or "INTEREST CR" in n or "INTEREST CREDIT" in n:
        return "interest", L["interest"], "income_interest", "high"
    if not is_credit and ("MONIES" in n) and role == "savings":
        return "cashback_refund", L["cashback_refund"], "income_cashback", "high"
    if is_credit and ("CASHBACK" in cat or "CASHBACK" in n or "REWARDED FOR PAYIN" in n) and abs(amt) <= 10:
        return "cashback", L["cashback"], "income_misc", "high"
    if not is_credit and "CARD@" in n and abs(amt) > 500:
        return "cc_bill", L["cc_bill"], None, "ask"
    if "NEFT" in n and ("PAYPAL" in n or "WISE" in n or "PAYONEER" in n or "ESCROW" in n):
        return "payout", L["payout"].format(who=it.get("merchant") or "client"), "income_freelance", "ask"
    other = other_account(cfg, role)
    if other and (cat == "self transfer" or (is_credit and "SELF TRANSFER" in n)):
        return "transfer_in", L["transfer"].format(role=role), other, "ask"
    if other and not is_credit and "SELF TRANSFER" in cat.upper():
        return "transfer_out", L["transfer"].format(role=other), other, "ask"
    if not is_credit:
        return "spend", narr[:120] or None, "expense_misc", "ask"
    if it.get("merchant"):
        return "receipt", L["reimbursement"].format(who=it["merchant"]), "income_reimbursement", "ask"
    return "receipt", None, "income_reimbursement", "ask"


def suggest(book, cfg, role, it):
    rule, desc, counter_role, conf = classify(cfg, role, it)
    bank_guid = book.guid(role, cfg)
    splits = [[role, it["amt"]]]
    if counter_role:
        try:
            splits.append([counter_role, -it["amt"]])
            book.guid(counter_role, cfg)
        except SystemExit:
            counter_role, splits, conf = None, splits[:1], "ask"
    return {"rule": rule, "confidence": conf, "description": desc,
            "splits": splits if len(splits) > 1 else None,
            "note": None if len(splits) > 1 else f"needs a counter account (rule {rule}); add it to the spec by hand"}


# ------------------------------------------------------------------ commands
def cmd_bootstrap(a):
    cfg_hint = {"book": BOOK_DEFAULT, "accounts": {}, "roles": {}, "labels": {}}
    if os.path.exists(os.path.join(os.getcwd(), BOOK_DEFAULT)) or a.book:
        book = Book(a.book or BOOK_DEFAULT)
        banks = [p for p in sorted(book.paths) if "/" in p and book.acc[book.paths[p]]["account_type"] in ("BANK", "ASSET")]
        guessed = {}
        hints = {
            "expense_upi_lite": ("spend through upi lite", "upi lite"),
            "expense_misc": ("misc payments", "unclassified"),
            "income_interest": ("interest income",),
            "income_cashback": ("cashback", "rewards"),
            "income_misc": ("misc received",),
            "income_reimbursement": ("expense reimbursements", "reimbursements"),
            "income_freelance": ("freelance revenue", "consulting"),
            "cc_card_a": (),
            "cc_card_b": (),
        }
        for role, keys in hints.items():
            for p in sorted(book.paths):
                low = p.lower()
                if keys and any(k in low for k in keys):
                    guessed[role] = p
                    break
        cards = [p for p in sorted(book.paths) if p.startswith("Liabilities/Credit Cards/") and book.acc[book.paths[p]]["account_type"] == "LIABILITY"]
        if len(cards) > 0:
            guessed["cc_card_a"] = cards[0]
        if len(cards) > 1:
            guessed["cc_card_b"] = cards[1]
        bank_paths = [p for p in sorted(book.paths)
                      if book.acc[book.paths[p]]["account_type"] == "BANK"
                      and not any(x in p.lower() for x in ("inactive", "closed", "(closed)"))]
        if bank_paths:
            cfg_hint["accounts"]["checking"] = {"gnucash": bank_paths[0], "fold_bank_name": "<Fold bank_name>"}
        if len(bank_paths) > 1:
            cfg_hint["accounts"]["savings"] = {"gnucash": bank_paths[1], "fold_bank_name": "<Fold bank_name>"}
        cfg_hint["roles"] = guessed
        print("# detected bank accounts:", bank_paths)
    else:
        print("# no book found here; pass --book", file=sys.stderr)
    print("# paste this block into SKILL.md (replacing the existing one)")
    print("```json fold-sync-config")
    print(json.dumps(cfg_hint, indent=2))
    print("```")


def cmd_info(a):
    cfg = load_config(a.config)
    book = Book(cfg["book"])
    print(f"config: {cfg['_path']}")
    print(f"book:   {cfg['book']}")
    print(f"unbalanced transactions: {len(book.unbalanced())}")
    for role, spec in cfg.get("accounts", {}).items():
        path = spec["gnucash"] if isinstance(spec, dict) else spec
        g = book.paths.get(path)
        n = book.c.execute("select count(*) from splits where account_guid=?", (g,)).fetchone()[0] if g else "-"
        print(f"  bank  {role:<12} {path:<38} {'MISSING' if not g else g}  splits={n}")
    for role, path in cfg.get("roles", {}).items():
        g = book.paths.get(path)
        print(f"  role  {role:<18} {path:<38} {'MISSING' if not g else g}")
    if a.tree:
        print("\n--- account tree ---")
        print(book.tree())


def cmd_show(a):
    cfg = load_config(a.config)
    book = Book(cfg["book"])
    g = book.guid(a.account, cfg)
    names = book.paths_from_guid
    for r in book.c.execute("""select t.guid, t.post_date, t.description from transactions t
                               join splits s on s.tx_guid=t.guid
                               where s.account_guid=? order by t.post_date desc limit ?""", (g, a.limit)):
        print(r["post_date"][:10], "|", r["description"])
        for s in book.c.execute("select * from splits where tx_guid=?", (r["guid"],)):
            print("    %-42s %12.2f  qty=%12.2f" % (names.get(s["account_guid"], "?"),
                                                    s["value_num"] / s["value_denom"],
                                                    s["quantity_num"] / s["quantity_denom"]))


def cmd_dump(a):
    cfg = load_config(a.config)
    book = Book(cfg["book"])
    rows = bank_rows(book, book.guid(a.account, cfg), a.since)
    payload = json.dumps(rows)
    if a.out:
        open(a.out, "w", encoding="utf-8").write(payload)
        print(f"{len(rows)} rows -> {a.out}")
    else:
        print(payload)


def cmd_diff(a):
    cfg = load_config(a.config)
    book = Book(cfg["book"])
    fold = json.load(open(a.fold, encoding="utf-8"))
    since = a.since or min(ist_date(r[0]) for r in fold)
    gc = bank_rows(book, book.guid(a.account, cfg), since)

    recs = [{"date": g[0], "desc": g[1], "amt": g[2], "used": False} for g in gc]
    items = []
    for r in fold:
        utc, typ, amount, merch, cat, narr = (list(r) + ["", "", ""])[:6]
        items.append({"utc": utc, "local": ist_date(utc), "type": str(typ).upper(),
                      "amt": round(amount if str(typ).upper() == "CREDIT" else -amount, 2),
                      "merchant": merch, "cat": cat, "narr": narr, "hit": None})
    for tol in (0, 1):
        for it in items:
            if it["hit"]:
                continue
            for g in recs:
                if g["used"] or abs(g["amt"] - it["amt"]) >= 0.02:
                    continue
                if tol == 0 and g["date"] != it["local"]:
                    continue
                if tol == 1 and g["date"] not in (shift(it["local"], -1), shift(it["local"], 1)):
                    continue
                g["used"], it["hit"] = True, g
                break

    missing = [i for i in items if not i["hit"]]
    out = {
        "account": a.account, "since": since,
        "fold_rows": len(items), "gc_rows": len(recs),
        "matched": len(items) - len(missing),
        "missing": [{**{k: i[k] for k in ("local", "utc", "type", "amt", "merchant", "cat", "narr")},
                     "suggested": suggest(book, cfg, a.account, i)} for i in missing],
        "gc_only": [{"date": g["date"], "amt": g["amt"], "desc": g["desc"]} for g in recs if not g["used"]],
    }
    print(json.dumps(out, indent=1, ensure_ascii=False))


def cmd_apply(a):
    cfg = load_config(a.config)
    spec = json.load(open(a.spec, encoding="utf-8"))
    check_closed()
    book = Book(cfg["book"], ro=False)
    resolved = []
    for e in spec:
        splits = [(book.guid(p, cfg), round(float(v), 2), book.name_of(book.guid(p, cfg))) for p, v in e["splits"]]
        total = round(sum(v for _, v, _ in splits), 2)
        if abs(total) > 0.001:
            sys.exit(f"entry {e['date']} {e['description']!r} does not balance: {total}")
        if len(splits) < 2:
            sys.exit(f"entry {e['date']} needs at least 2 splits")
        resolved.append((e["date"], e["description"], splits))

    for date, desc, splits in resolved:
        print(f"  {date}  {desc}")
        for _, v, name in splits:
            print(f"      {name:<42} {v:12.2f}")
    if a.dry_run:
        print("dry run — nothing written")
        return

    backup = f"{book.path}.bak-{dt.datetime.now().strftime('%Y%m%d%H%M%S')}"
    shutil.copy2(book.path, backup)
    inr = [r["guid"] for r in book.c.execute("select guid from commodities where mnemonic='INR'")]
    if not inr:
        sys.exit("no INR commodity in the book")
    enter = dt.datetime.now(dt.UTC).strftime("%Y-%m-%d %H:%M:%S")
    for date, desc, splits in resolved:
        tx = uuid.uuid4().hex
        book.c.execute("""insert into transactions (guid,currency_guid,num,post_date,enter_date,description)
                          values (?,?,?,?,?,?)""", (tx, inr[0], "", f"{date} {POST_TIME}", enter, desc))
        for g, v, _ in splits:
            cents = int(round(v * 100))
            book.c.execute("""insert into splits (guid,tx_guid,account_guid,memo,action,reconcile_state,
                                                 reconcile_date,value_num,value_denom,quantity_num,
                                                 quantity_denom,lot_guid)
                              values (?,?,?,?,?,?,?,?,?,?,?,?)""",
                           (uuid.uuid4().hex, tx, g, "", "", "n", EPOCH, cents, 100, cents, 100, None))
    book.c.commit()
    bad = book.unbalanced()
    print(f"inserted {len(resolved)} transaction(s); backup: {backup}")
    print("unbalanced:", [(r["description"], r["tot"]) for r in bad] or "none")
    if bad:
        sys.exit(1)


def config_from_argv():
    argv = sys.argv[1:]
    for flag in ("--config", "-c"):
        if flag in argv:
            i = argv.index(flag)
            if i + 1 < len(argv):
                return argv[i + 1]
    return None


def main():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--config", "-c", help="config file (default: the fold-sync-config block in SKILL.md)")
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
                                parents=[common])
    sub = p.add_subparsers(dest="cmd", required=True)

    def add(name):
        return sub.add_parser(name, parents=[common])

    s = add("bootstrap"); s.add_argument("--book"); s.set_defaults(fn=cmd_bootstrap)
    s = add("info"); s.add_argument("--tree", action="store_true"); s.set_defaults(fn=cmd_info)
    s = add("show"); s.add_argument("--account", required=True); s.add_argument("--limit", type=int, default=15); s.set_defaults(fn=cmd_show)
    s = add("dump"); s.add_argument("--account", required=True); s.add_argument("--since", default="1970-01-01"); s.add_argument("--out"); s.set_defaults(fn=cmd_dump)
    s = add("diff"); s.add_argument("--account", required=True); s.add_argument("--fold", required=True); s.add_argument("--since"); s.set_defaults(fn=cmd_diff)
    s = add("apply"); s.add_argument("--spec", required=True); s.add_argument("--dry-run", action="store_true"); s.set_defaults(fn=cmd_apply)

    a = p.parse_args()
    a.config = a.config or config_from_argv()
    a.fn(a)


if __name__ == "__main__":
    main()
