import sqlite3, base64, json, re, struct, os
from get_agy_quota import parse_proto, VSCDB_PATH

conn = sqlite3.connect(VSCDB_PATH)
cur = conn.cursor()
cur.execute("SELECT value FROM ItemTable WHERE key = 'antigravityUnifiedStateSync.userStatus';")
row = cur.fetchone()
raw = base64.b64decode(row[0])
chunks = re.findall(rb'[A-Za-z0-9+/=]{40,}', raw)
for c in chunks:
    try:
        d = base64.b64decode(c)
        if b'Gemini 3.8 Flash (High)' in d:
            parsed = parse_proto(d)
            for item in parsed:
                if item[0] == 33 and item[3]:
                    for s in item[3]:
                        if s[0] == 1 and s[3]:
                            is_gemini = False
                            for mf in s[3]:
                                if mf[0] == 1 and mf[1] == 'bytes' and b'Gemini' in mf[2]:
                                    is_gemini = True
                                    print('=== MODEL:', mf[2].decode(errors='ignore'))
                            if is_gemini:
                                for mf in s[3]:
                                    val_repr = str(mf[2])[:100] if len(mf) > 2 else ""
                                    sub_repr = f"sub_count={len(mf[3])}" if len(mf) > 3 and mf[3] else "no_sub"
                                    print(f"  Field {mf[0]} ({mf[1]}): {sub_repr} {val_repr}")
                                    if len(mf) > 3 and mf[3]:
                                        for sf in mf[3]:
                                            s_val = str(sf[2])[:80] if len(sf) > 2 else ""
                                            print(f"     Sub {sf[0]} ({sf[1]}): {s_val}")
                                            if len(sf) > 3 and sf[3]:
                                                for ssf in sf[3]:
                                                    ss_val = str(ssf[2])[:80] if len(ssf) > 2 else ""
                                                    print(f"        SubSub {ssf[0]} ({ssf[1]}): {ss_val}")
    except:
        pass
