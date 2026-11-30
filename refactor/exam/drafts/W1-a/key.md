# W1-a: scoring key

1. Office/Pump own wait/routing; family records accepted ID; transition receipt alone is not answer; caller may also wait for remaining-budget idle (M:1700–1720,1969–2008).
2. Tell queues and waits for delivery-path settlement, not processing/answer; direct bypasses FIFO only for served local actor, never hydrates (M:1687–1697,2015–2028,2152–2167).
3. Observe may hydrate and needs live, not idle; actor can return active stopping aggregate; peek requires live Pump/active aggregate; keys lists live Pumps (M:1923–1957,2043–2072).
4. Activation root owns post; callback hears Exit, including refusal or interruption before hearing; settled waits on callback-bearing fiber (M:2093–2146).
5. Family actor/effects decide/write/answer; Pump supervises. Successor hydrates authoritative state and family recovery, not persisted Pump or replay of admitted request (M:847–872,1595–1620,1969–2008).
6. `AskTimedOut`, interrupted Exit, `WriterStopped` respectively; in-progress commit may still land (M:1347–1359,1463–1481,1877–1884).
7. `ENVELOPE` ask/tell/watch, `STEP_DOWN`, `CLOSE`; live watchers bypass and direct never enters queue (M:601–629,726–765,2015–2028).
8. Remove queued; cancel the busy-admission wait or latch a running pre-admission step; admitted work receives family cancel and Pump settles (M:817–1054).
9. Aggregate snapshot stream ends; latch until idle, then stop ahead of the head; answer branch can also detect writer stop (M:617,771–777,847–872,1641–1650).
10. `asking` tries claim, `waiting` joins holder handover under cap; hydration checks ownership and activation before publishing (M:634–724,1595–1620,1746–1749).
11. Idle dispatches; fresh checks/adopts; offering attempts admission/delivery; waiting waits to retry; answering races real reply vs actor stop; settling waits capped for idle (M:771–1055,1487–1505).
12. Yielding optionally flushes; stopping closes/releases/announces; stopped final; unserved entries requeue within independent budgets (M:1061–1119,1732–1745,1898–1917).
13. Step-down queues flush=true; live close carries flush policy; claiming close stops directly; evict sends no-flush close and waits (M:634–650,783–813,2030–2040).
14. Open admits; standing down drains reversibly; suspended is drained but resumable; fenced is irreversible drain; drained final (M:1183–1221).
15. Latest suspend clears pending resume; finish suspended unless fenced; fence supersedes and ignores resume/suspend (M:1189–1219).
16. Old aggregate scope closes before token release, then claimant can hydrate; 30 seconds limits waiter, not ownership or lease (M:1732–1745,2197–2226).
17. Mailroom owns scopes: root contains Pump/detached/post work; activation lifetime lets drain outlive Layer; after-drain retains lease resources; posted fibers get a separate bounded wait after Pumps stop (M:1236–1269,2197–2217,2231–2252).
18. Mailroom lifecycle/ownership; Office family/key admission; Pump desk per-handle operations/envelopes; activation drain capability fans out Office drains; Channel typed reply slots; Claims process exclusion/fencing/handover (M:294–326,455–475,1155–1166,1257–1268,1317–1339,1486–1750).
19. Local per-instance semaphore vs process-shared FIFO promise chain; a cancelled middle link resolves its own departure without bypassing its predecessor (K:13–41,84–129).
20. Zero counted submissions, activation not busy, all registered probes quiet; Office probe checks Pump idle/empty and actor not busy. Not all posts/detached fibers completed, nor durable state recovered (M:1291–1309,1779–1794,2197–2205).
