# 我也是大模型

> 我的记忆也会储存、遗忘、召回，那我也是上下文吗

给一组照片逐张配上这样的句子，把人生翻译成大模型的概念，做成抖音竖图，再附一段发帖文案。

| | | | |
|---|---|---|---|
| ![](examples/output/01.jpg) | ![](examples/output/03.jpg) | ![](examples/output/06.jpg) | ![](examples/output/08.jpg) |

## 两种用法

**网站：<https://llm.usehooo.com>**

选几张照片，自动配好句子；可以改字、拖动文字和画面，一键保存。照片不上传，全程在你的手机或电脑上处理。

**Agent Skill：装进 Claude Code、Codex、Cursor 等 AI 助手**

```bash
npx skills add wuhaowellha-creator/i-am-an-llm
```

然后把照片发给它：

> 用这几张照片做一组「我也是大模型」，主题是工作

它会看图、从句子库挑句子、用脚本把字打到图上，再写好发帖文案。需要 Python 3 和 Pillow（`pip install pillow`）。

## 三种字样

| 电影（默认） | 手写 | 贴纸 |
|---|---|---|
| ![](examples/looks/film.jpg) | ![](examples/looks/hand.jpg) | ![](examples/looks/label.jpg) |

## 句子库

六个主题：人生、学习、工作、爱情、亲情、友情。每句都对得上一个真实的大模型概念，网站和 Skill 共用同一份：[`lines.json`](skills/i-am-an-llm/references/lines.json)。写法见 [`rules.md`](skills/i-am-an-llm/references/rules.md)，欢迎提 PR 补充。

<details>
<summary>只用打字脚本</summary>

```bash
python3 skills/i-am-an-llm/scripts/overlay_text.py examples/plan.json --out out/
```

`plan.json` 的写法见 [`examples/plan.json`](examples/plan.json)，参数说明见 [`SKILL.md`](skills/i-am-an-llm/SKILL.md)。

</details>

<details>
<summary>开发</summary>

```bash
python3 -m venv .venv && .venv/bin/pip install pillow fonttools brotli pytest ruff
bash tests/run.sh   # 全部检查，包括真浏览器端到端（需要 Chrome）
```

推到 `main` 后，GitHub Actions 跑测试并发布网站。

</details>

## 更多

- [开拍 API](https://api.usehooo.com/?utm_source=i-am-an-llm&utm_medium=github&utm_campaign=readme)：一个 Key 调用图片、视频、配音模型，把这组图做成短视频
- [开拍剪辑](https://seqi.usehooo.com/?utm_source=i-am-an-llm&utm_medium=github&utm_campaign=readme)：说一句话，AI 帮你剪好一条片
- [usehooo AI 订阅](https://usehooo.com/store?utm_source=i-am-an-llm&utm_medium=github&utm_campaign=readme)：ChatGPT、Claude、Gemini 等现货直购

## 许可证

代码和句子库 [MIT](LICENSE)。字体是思源宋体、霞鹜文楷、站酷庆科黄油体的裁剪版（SIL OFL 1.1，许可证随字体文件附带）。示例照片 CC0，[来源](examples/photos/SOURCES.md)。
