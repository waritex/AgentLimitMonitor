import sys, ctypes, json
from ctypes import wintypes

class CREDENTIAL(ctypes.Structure):
    _fields_ = [
        ('Flags', wintypes.DWORD),
        ('Type', wintypes.DWORD),
        ('TargetName', wintypes.LPWSTR),
        ('Comment', wintypes.LPWSTR),
        ('LastWritten', wintypes.FILETIME),
        ('CredentialBlobSize', wintypes.DWORD),
        ('CredentialBlob', ctypes.POINTER(ctypes.c_byte)),
        ('Persist', wintypes.DWORD),
        ('AttributeCount', wintypes.DWORD),
        ('Attributes', ctypes.c_void_p),
        ('TargetAlias', wintypes.LPWSTR),
        ('UserName', wintypes.LPWSTR),
    ]

def read_cred(target_name):
    advapi = ctypes.WinDLL('Advapi32.dll')
    cred_read = advapi.CredReadW
    cred_read.argtypes = [wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.POINTER(CREDENTIAL))]
    cred_read.restype = wintypes.BOOL

    pcred = ctypes.POINTER(CREDENTIAL)()
    if cred_read(target_name, 1, 0, ctypes.byref(pcred)):
        blob = bytes(pcred.contents.CredentialBlob[:pcred.contents.CredentialBlobSize])
        return blob.decode('utf-8', errors='ignore')
    return None

if __name__ == '__main__':
    target = sys.argv[1] if len(sys.argv) > 1 else 'gemini:antigravity'
    res = read_cred(target)
    if res:
        print(res)
    else:
        sys.exit(1)
