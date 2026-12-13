# TLS 测试 fixture

`ca.pem` / `ca.key` / `server.pem` / `server.key` 是**只用于测试**的证书，由
`make-certs.py` 生成（Python 3 + `cryptography`，一次性）：

```
CA        CN=DLS test CA (not trusted anywhere)
服务器    CN=127.0.0.1，SAN = IP:127.0.0.1 + DNS:localhost
有效期    20 年（测试证书过期只会让 CI 莫名其妙地红）
```

**私钥是故意提交的**：它没有、也不会有任何生产用途，不被任何真实系统信任。
提交它换来的是——测试不依赖 openssl、不联网、每次结果一致。

`test/tls-merge.test.mjs` 用它在子进程里做端到端验证：

```
反例  不注入 → 自签证书必须被拒（证明这台服务器确实不被默认信任）
正例  注入   → 握手成功，且信任列表恰好长一条
```

重新生成（只有想换密钥/延长有效期时才需要）：

```bash
python make-certs.py
```
