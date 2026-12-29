## auth, 10 VUs, 30s
total: 333 requests, 10.9 req/s, error rate 0.00%, avg 915 ms, median 547 ms, p95 2738 ms, p99 3728 ms, max 7352 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| auth.login | 111 | 2024 | 1774 | 3519 | 3981 | 7352 |
| auth.me | 111 | 229 | 272 | 475 | 588 | 632 |
| auth.refresh | 111 | 493 | 547 | 786 | 1068 | 1158 |
api: CPU avg 101% max 112% (100% = one core), RSS avg 296 MB max 427 MB
api2: CPU avg 1% max 17% (100% = one core), RSS avg 237 MB max 390 MB
postgres: CPU avg 2% max 5% (100% = one core), RSS avg 925 MB max 2605 MB
redis: CPU avg 0% max 2% (100% = one core), RSS avg 13 MB max 13 MB
k6: CPU avg 1% max 3% (100% = one core), RSS avg 39 MB max 40 MB

## auth, 50 VUs, 30s
total: 369 requests, 11.1 req/s, error rate 2.44%, avg 4460 ms, median 1929 ms, p95 14627 ms, p99 22550 ms, max 31031 ms; checks 97.56% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| auth.login | 123 | 10789 | 8836 | 21893 | 25697 | 31031 |
| auth.me | 123 | 1163 | 1268 | 2722 | 3649 | 4145 |
| auth.refresh | 123 | 1428 | 1397 | 3192 | 4265 | 4490 |
api: CPU avg 101% max 108% (100% = one core), RSS avg 237 MB max 239 MB
api2: CPU avg 0% max 1% (100% = one core), RSS avg 161 MB max 161 MB
postgres: CPU avg 2% max 7% (100% = one core), RSS avg 955 MB max 992 MB
redis: CPU avg 0% max 1% (100% = one core), RSS avg 12 MB max 12 MB
k6: CPU avg 1% max 5% (100% = one core), RSS avg 49 MB max 51 MB

