"""
一次性生成测试用的 CA 与服务器证书。

为什么提交私钥：这是**只用于本地测试**的密钥，证书的 SAN 只有 127.0.0.1 / localhost，
它不被任何真实系统信任，也没有任何生产用途。把它提交进仓库，换来的是测试不需要
openssl、不需要联网、每次结果一致。
"""

import datetime
import ipaddress
import pathlib

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

OUT = pathlib.Path(__file__).resolve().parent
now = datetime.datetime.now(datetime.timezone.utc)
# 20 年：测试证书过期只会让 CI 莫名其妙地红，而它本来就没有安全意义。
expiry = now + datetime.timedelta(days=365 * 20)


def key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def write_key(name, private_key):
    (OUT / name).write_bytes(
        private_key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )


ca_key = key()
ca_name = x509.Name(
    [
        x509.NameAttribute(NameOID.COMMON_NAME, "DLS test CA (not trusted anywhere)"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "dsh-download-server test fixture"),
    ]
)
ca_cert = (
    x509.CertificateBuilder()
    .subject_name(ca_name)
    .issuer_name(ca_name)
    .public_key(ca_key.public_key())
    .serial_number(x509.random_serial_number())
    .not_valid_before(now - datetime.timedelta(days=1))
    .not_valid_after(expiry)
    .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
    .sign(ca_key, hashes.SHA256())
)
write_key("ca.key", ca_key)
(OUT / "ca.pem").write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))

server_key = key()
server_cert = (
    x509.CertificateBuilder()
    .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")]))
    .issuer_name(ca_name)
    .public_key(server_key.public_key())
    .serial_number(x509.random_serial_number())
    .not_valid_before(now - datetime.timedelta(days=1))
    .not_valid_after(expiry)
    .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
    .add_extension(
        x509.SubjectAlternativeName(
            [
                x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
                x509.DNSName("localhost"),
            ]
        ),
        critical=False,
    )
    .sign(ca_key, hashes.SHA256())
)
write_key("server.key", server_key)
(OUT / "server.pem").write_bytes(server_cert.public_bytes(serialization.Encoding.PEM))

for name in ("ca.pem", "ca.key", "server.pem", "server.key"):
    path = OUT / name
    print(f"{name:12} {path.stat().st_size:5} bytes")
