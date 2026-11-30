# policy a · 盯住补丁自己声称要治的失败

tool_deny / ask_before 只认 `tool_error:<target.tool>`；prompt_add 只认 `why` 里点名的 `kind:key`，没点名才退回最高频——全局最高频常与这条补丁无关，拿它设窗就是让别处的失败给这条补丁判刑；基线 < 2 次不开窗。
会输在：失败分散在多个键上（每个都 < 2 次）时我们不开窗，自动退休失灵、只剩 review 兜底；而且只数一个键看不见旁路伤害——别处报错暴涨时，我们仍判 improved。
