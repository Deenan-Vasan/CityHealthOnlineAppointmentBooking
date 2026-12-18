"""Issue only harmless synthetic GET probes to local EC2 Nginx listeners."""
import socket
import ssl

HOST = "cityhealth.agoraaidemo.in"
MARKER = "ce91" * 16
PATH = f"/pstn/{MARKER}"


def probe(label, port, payload, name=None):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=4) as raw:
            if port == 443:
                # A no-SNI probe deliberately exercises the default host. Only
                # opaque synthetic markers go over this loopback connection.
                context = ssl.create_default_context()
                if name is None:
                    context.check_hostname = False
                    context.verify_mode = ssl.CERT_NONE
                with context.wrap_socket(raw, server_hostname=name) as tls:
                    status = status_code(tls, payload)
            else:
                status = status_code(raw, payload)
        print(f"{label}: {status}")
    except ssl.SSLError:
        print(f"{label}: TLS rejected")
    except OSError:
        print(f"{label}: inconclusive (connection error)")


def status_code(conn, payload):
    conn.sendall(payload.encode("ascii"))
    first_line = conn.makefile("rb").readline(256)
    fields = first_line.split(maxsplit=2)
    if len(fields) > 1 and fields[0].startswith(b"HTTP/") and len(fields[1]) == 3 and fields[1].isdigit():
        return "HTTP " + fields[1].decode("ascii")
    return "closed without an HTTP status" if not first_line else "inconclusive (non-HTTP response)"


probe("HTTP before Host selection", 80, f"GET {PATH} NOT-HTTP\r\n\r\n")
probe("HTTP missing Host", 80, f"GET {PATH} HTTP/1.1\r\nConnection: close\r\n\r\n")
probe("HTTPS default listener without SNI", 443, f"GET {PATH} NOT-HTTP\r\n\r\n")
probe("HTTPS named host, duplicate Host", 443,
      f"GET {PATH} HTTP/1.1\r\nHost: {HOST}\r\nHost: {HOST}\r\nConnection: close\r\n\r\n", HOST)
probe("HTTPS named host, invalid path encoding", 443,
      f"GET {PATH}/%GG HTTP/1.1\r\nHost: {HOST}\r\nConnection: close\r\n\r\n", HOST)
