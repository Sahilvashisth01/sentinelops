## api, 10 VUs, 60s
total: 42772 requests, 708.5 req/s, error rate 0.00%, avg 14 ms, median 13 ms, p95 24 ms, p99 30 ms, max 318 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 4035 | 13 | 13 | 19 | 24 | 58 |
| analytics.incidents | 4035 | 18 | 17 | 25 | 30 | 48 |
| analytics.latency | 4035 | 13 | 12 | 21 | 27 | 40 |
| analytics.overview | 4035 | 18 | 17 | 27 | 35 | 139 |
| analytics.uptime | 4035 | 9.74 | 9.33 | 15 | 18 | 55 |
| health | 4035 | 8.08 | 7.70 | 13 | 16 | 52 |
| incidents.comment | 807 | 25 | 24 | 36 | 42 | 64 |
| incidents.get | 4035 | 17 | 16 | 24 | 29 | 47 |
| incidents.list | 4035 | 14 | 13 | 20 | 25 | 45 |
| monitors.create | 807 | 20 | 19 | 29 | 36 | 67 |
| monitors.delete | 807 | 20 | 20 | 29 | 36 | 64 |
| monitors.get | 4035 | 11 | 10 | 16 | 20 | 29 |
| monitors.list | 4035 | 13 | 12 | 19 | 23 | 78 |
api: CPU avg 107% max 121% (100% = one core), RSS avg 383 MB max 398 MB
postgres: CPU avg 56% max 70% (100% = one core), RSS avg 999 MB max 1123 MB
redis: CPU avg 5% max 7% (100% = one core), RSS avg 12 MB max 12 MB
k6: CPU avg 25% max 28% (100% = one core), RSS avg 46 MB max 50 MB

## api, 50 VUs, 60s
total: 48274 requests, 797.3 req/s, error rate 0.00%, avg 62 ms, median 57 ms, p95 100 ms, p99 112 ms, max 277 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 4554 | 59 | 59 | 70 | 77 | 135 |
| analytics.incidents | 4554 | 90 | 90 | 108 | 117 | 172 |
| analytics.latency | 4554 | 54 | 52 | 71 | 79 | 95 |
| analytics.overview | 4554 | 88 | 87 | 105 | 127 | 226 |
| analytics.uptime | 4554 | 40 | 40 | 48 | 64 | 176 |
| health | 4554 | 33 | 32 | 39 | 46 | 233 |
| incidents.comment | 911 | 103 | 104 | 120 | 130 | 135 |
| incidents.get | 4554 | 87 | 86 | 104 | 113 | 186 |
| incidents.list | 4554 | 59 | 59 | 71 | 80 | 149 |
| monitors.create | 911 | 79 | 79 | 92 | 99 | 106 |
| monitors.delete | 911 | 78 | 78 | 91 | 97 | 110 |
| monitors.get | 4554 | 46 | 46 | 54 | 59 | 73 |
| monitors.list | 4554 | 52 | 52 | 62 | 70 | 97 |
api: CPU avg 110% max 117% (100% = one core), RSS avg 408 MB max 417 MB
postgres: CPU avg 67% max 91% (100% = one core), RSS avg 1224 MB max 1253 MB
redis: CPU avg 5% max 6% (100% = one core), RSS avg 13 MB max 13 MB
k6: CPU avg 27% max 31% (100% = one core), RSS avg 62 MB max 67 MB

## api, 100 VUs, 60s
total: 48403 requests, 793.4 req/s, error rate 0.00%, avg 125 ms, median 105 ms, p95 245 ms, p99 260 ms, max 536 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 4566 | 123 | 125 | 147 | 158 | 354 |
| analytics.incidents | 4566 | 215 | 220 | 259 | 271 | 289 |
| analytics.latency | 4566 | 90 | 88 | 143 | 157 | 196 |
| analytics.overview | 4566 | 221 | 220 | 257 | 510 | 536 |
| analytics.uptime | 4566 | 42 | 42 | 52 | 92 | 167 |
| health | 4566 | 58 | 59 | 73 | 81 | 252 |
| incidents.comment | 914 | 137 | 140 | 163 | 169 | 190 |
| incidents.get | 4566 | 212 | 216 | 253 | 264 | 291 |
| incidents.list | 4566 | 125 | 127 | 147 | 155 | 188 |
| monitors.create | 914 | 112 | 114 | 135 | 145 | 173 |
| monitors.delete | 914 | 111 | 114 | 132 | 139 | 162 |
| monitors.get | 4566 | 79 | 79 | 95 | 107 | 139 |
| monitors.list | 4566 | 86 | 86 | 103 | 162 | 231 |
api: CPU avg 114% max 124% (100% = one core), RSS avg 425 MB max 427 MB
postgres: CPU avg 66% max 153% (100% = one core), RSS avg 1294 MB max 1305 MB
redis: CPU avg 5% max 6% (100% = one core), RSS avg 13 MB max 13 MB
k6: CPU avg 27% max 32% (100% = one core), RSS avg 80 MB max 86 MB

## api, 250 VUs, 60s
total: 49122 requests, 790.3 req/s, error rate 0.00%, avg 311 ms, median 240 ms, p95 690 ms, p99 746 ms, max 2149 ms; checks 100.00% ok
| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |
|---|---:|---:|---:|---:|---:|---:|
| alerts.history | 4634 | 310 | 300 | 387 | 423 | 469 |
| analytics.incidents | 4634 | 587 | 575 | 730 | 787 | 814 |
| analytics.latency | 4634 | 196 | 177 | 329 | 387 | 482 |
| analytics.overview | 4634 | 589 | 572 | 732 | 787 | 830 |
| analytics.uptime | 4634 | 46 | 39 | 57 | 251 | 503 |
| health | 4634 | 196 | 149 | 228 | 1662 | 2149 |
| incidents.comment | 927 | 228 | 224 | 289 | 315 | 344 |
| incidents.get | 4634 | 586 | 569 | 727 | 780 | 811 |
| incidents.list | 4634 | 311 | 303 | 388 | 434 | 474 |
| monitors.create | 927 | 205 | 199 | 260 | 293 | 332 |
| monitors.delete | 927 | 203 | 198 | 260 | 277 | 331 |
| monitors.get | 4634 | 172 | 167 | 218 | 244 | 293 |
| monitors.list | 4634 | 178 | 172 | 226 | 275 | 417 |
api: CPU avg 123% max 133% (100% = one core), RSS avg 458 MB max 462 MB
postgres: CPU avg 64% max 147% (100% = one core), RSS avg 1322 MB max 1340 MB
redis: CPU avg 5% max 6% (100% = one core), RSS avg 13 MB max 13 MB
k6: CPU avg 26% max 32% (100% = one core), RSS avg 131 MB max 140 MB

