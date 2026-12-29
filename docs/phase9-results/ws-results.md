# 1000 STOMP clients over 2 API node(s): http://localhost:19080, http://localhost:19082
opened 1000 sessions in 0.3 s (batches of 100)
connect (TCP + WebSocket upgrade + STOMP CONNECTED): n=1000 avg 22.4 ms, median 17.7, p95 36.8, p99 41.4, max 42.6
subscribe (SUBSCRIBE -> RECEIPT, includes membership check): n=1000 avg 4.8 ms, median 4.5, p95 8.9, p99 11.2, max 11.9
REST pause/resume -> MONITOR_STATUS_CHANGED at each client (end to end, incl. the REST call): n=20000 avg 16.4 ms, median 16.1, p95 24.7, p99 28.9, max 32.7
deliveries: 20000 of 20000 expected
published 500 events in 3090 ms (162 events/s, 10 concurrent publishers)
delivered 500000 of 500000 messages; last delivery 3421 ms after the first publish => 146159 messages/s to clients
publish -> client latency under that burst: n=500000 avg 264.6 ms, median 215.8, p95 516.0, p99 566.0, max 704.1
node 2 stopped (3438 ms incl. graceful close); 500 clients reconnected to node 1 in 233 ms
missed-event replay: 500 of 500 reconnected clients received all 5 events published while disconnected; duplicates dropped by clients: 0
# 2000 STOMP clients over 2 API node(s): http://localhost:19080, http://localhost:19082
opened 2000 sessions in 0.8 s (batches of 100)
connect (TCP + WebSocket upgrade + STOMP CONNECTED): n=2000 avg 24.6 ms, median 20.6, p95 45.6, p99 63.1, max 72.8
subscribe (SUBSCRIBE -> RECEIPT, includes membership check): n=2000 avg 6.1 ms, median 5.5, p95 13.7, p99 16.2, max 20.7
REST pause/resume -> MONITOR_STATUS_CHANGED at each client (end to end, incl. the REST call): n=40000 avg 24.0 ms, median 23.5, p95 41.4, p99 46.8, max 50.9
deliveries: 40000 of 40000 expected
published 500 events in 5107 ms (98 events/s, 10 concurrent publishers)
delivered 1000000 of 1000000 messages; last delivery 7816 ms after the first publish => 127949 messages/s to clients
publish -> client latency under that burst: n=1000000 avg 1731.7 ms, median 1723.9, p95 2846.4, p99 3010.7, max 3081.8
node 2 stopped (4295 ms incl. graceful close); 1000 clients reconnected to node 1 in 490 ms
missed-event replay: 1000 of 1000 reconnected clients received all 5 events published while disconnected; duplicates dropped by clients: 0
