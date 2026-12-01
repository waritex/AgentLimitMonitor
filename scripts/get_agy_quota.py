import sqlite3, base64, json, re, struct, os

VSCDB_PATH = os.path.expandvars(r'%APPDATA%\Antigravity IDE\User\globalStorage\state.vscdb')

def parse_proto(b, depth=0):
    i = 0
    res = []
    while i < len(b):
        shift = 0
        tag = 0
        while True:
            if i >= len(b): return res
            byte = b[i]
            i += 1
            tag |= (byte & 0x7F) << shift
            if not (byte & 0x80): break
            shift += 7
        field_num = tag >> 3
        wire_type = tag & 7
        
        if wire_type == 0:
            val = 0
            shift = 0
            while True:
                if i >= len(b): break
                byte = b[i]
                i += 1
                val |= (byte & 0x7F) << shift
                if not (byte & 0x80): break
                shift += 7
            res.append((field_num, 'varint', val))
        elif wire_type == 1:
            val = b[i:i+8]
            i += 8
            res.append((field_num, '64bit', val))
        elif wire_type == 2:
            length = 0
            shift = 0
            while True:
                if i >= len(b): break
                byte = b[i]
                i += 1
                length |= (byte & 0x7F) << shift
                if not (byte & 0x80): break
                shift += 7
            val = b[i:i+length]
            i += length
            sub = None
            if depth < 4 and len(val) > 2:
                try:
                    sub = parse_proto(val, depth + 1)
                except:
                    pass
            res.append((field_num, 'bytes', val, sub))
        elif wire_type == 5:
            val = struct.unpack('<f', b[i:i+4])[0] if i+4 <= len(b) else 0
            i += 4
            res.append((field_num, 'float32', val))
        else:
            break
    return res

def get_agy_data():
    if not os.path.exists(VSCDB_PATH):
        return None

    try:
        conn = sqlite3.connect(VSCDB_PATH)
        cur = conn.cursor()
        cur.execute("SELECT value FROM ItemTable WHERE key = 'antigravityUnifiedStateSync.userStatus';")
        row = cur.fetchone()
        if not row:
            return None

        raw = base64.b64decode(row[0])
        chunks = re.findall(rb'[A-Za-z0-9+/=]{40,}', raw)
        target_bin = None
        for c in chunks:
            try:
                d = base64.b64decode(c)
                if b'Google AI Pro' in d or b'g1-pro-tier' in d:
                    target_bin = d
                    break
            except:
                pass

        if not target_bin:
            return None

        parsed = parse_proto(target_bin)
        
        tier = "Google AI Pro"
        models = []

        for item in parsed:
            if item[0] == 36: # tier info
                sub = item[3]
                if sub:
                    for sf in sub:
                        if sf[0] == 2 and sf[1] == 'bytes':
                            try: tier = sf[2].decode('utf-8')
                            except: pass
            elif item[0] == 33: # models & quotas
                sub = item[3]
                if sub:
                    for s in sub:
                        if s[0] == 1:
                            model_sub = s[3]
                            m_name = ""
                            m_frac = 1.0
                            m_reset = None
                            for mf in model_sub:
                                if mf[0] == 1 and mf[1] == 'bytes':
                                    try: m_name = mf[2].decode('utf-8')
                                    except: pass
                                elif mf[0] == 15 and mf[3]:
                                    for qf in mf[3]:
                                        if qf[0] == 1 and qf[1] == 'float32':
                                            m_frac = qf[2]
                                        elif qf[0] == 2 and qf[3]:
                                            for tf in qf[3]:
                                                if tf[0] == 1 and tf[1] == 'varint':
                                                    m_reset = tf[2]
                            if m_name and 'gemini' in m_name.lower():
                                models.append({
                                    "name": m_name,
                                    "remainingFraction": m_frac,
                                    "usedPercent": max(0, min(100, round((1.0 - m_frac) * 100))),
                                    "remainingPercent": max(0, min(100, round(m_frac * 100))),
                                    "resetTimestamp": m_reset
                                })

        return {
            "tier": tier,
            "models": models
        }
    except Exception as e:
        return {"error": str(e)}

if __name__ == '__main__':
    data = get_agy_data()
    print(json.dumps(data, indent=2))
