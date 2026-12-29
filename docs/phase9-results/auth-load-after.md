## auth, 10 VUs, 30s
total: 1293 requests, 42.1 req/s, error rate 0.00%, avg 235 ms, median 6.45 ms, p95 780 ms, p99 809 ms, max 914 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| auth.login | 431 | 695 | 674 | 803 | 816 | 914 |
| auth.me | 431 | 2.78 | 2.19 | 7.02 | 9.72 | 12 |
| auth.refresh | 431 | 6.82 | 6.12 | 13 | 17 | 28 |
api: CPU avg 308% max 316% (100% = one core), RSS avg 252 MB max 284 MB
postgres: CPU avg 5% max 7% (100% = one core), RSS avg 213 MB max 272 MB
redis: CPU avg 1% max 2% (100% = one core), RSS avg 11 MB max 11 MB
k6: CPU avg 3% max 5% (100% = one core), RSS avg 41 MB max 42 MB

## auth, 50 VUs, 30s
total: 1425 requests, 42.5 req/s, error rate 0.00%, avg 1115 ms, median 5.56 ms, p95 3557 ms, p99 3575 ms, max 3633 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| auth.login | 475 | 3335 | 3520 | 3572 | 3583 | 3633 |
| auth.me | 475 | 2.35 | 1.86 | 5.26 | 7.75 | 17 |
| auth.refresh | 475 | 6.13 | 5.35 | 13 | 17 | 21 |
api: CPU avg 307% max 314% (100% = one core), RSS avg 322 MB max 354 MB
postgres: CPU avg 5% max 7% (100% = one core), RSS avg 286 MB max 532 MB
redis: CPU avg 1% max 2% (100% = one core), RSS avg 11 MB max 11 MB
k6: CPU avg 3% max 4% (100% = one core), RSS avg 52 MB max 53 MB

