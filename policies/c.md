# Policy c — 看相对变化

**假设**：判定该看涨了多少，而不是看有没有涨。3→4 是噪声，3→9 才是复发；`baseline = max(startCount, 1)`，`growth >= max(2, ceil(baseline * 0.5))` 判 `recurred`，否则 `improved`。
**窗口**：`untilCall = startCall + (cfg.watchCalls ?? 8)`；起点计数 ≥ 6 的补丁再加 4 次调用，证据越多越敢等。
**风险**：起点计数只有 2 时阈值被 `max(2, …)` 压到 2，一次偶发就判复发；prompt_add 盯的是全会话最高频键，补丁修好了 A 而 B 变吵，会把功劳记给它。
