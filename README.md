# 我也是大模型 · I am an LLM too

> 我的记忆也会储存、遗忘、召回，那我也是上下文吗

给一组照片逐张配上「我的 X 也会 A、B、C，那我也是 Y 吗」这样的句子：把人生翻译成大模型的概念，打到图上，输出抖音竖图（3:4），再附一段发帖文案。实况照片也能用，存出来是带字的短视频。

**两种用法：**

- 🌐 **网站**（不用装任何东西）：<https://llm.usehooo.com> —— 选照片，自动配好句子，可以改字、拖动文字和画面，一键保存。**照片不上传**，全程在你的手机或电脑上处理。
- 🤖 **Agent Skill**：装进 Claude Code、Codex、Cursor 等 AI 助手，把照片丢给它，它会看图配句、打字、写文案。

| | | | |
|---|---|---|---|
| ![](examples/output/01.jpg) | ![](examples/output/03.jpg) | ![](examples/output/06.jpg) | ![](examples/output/08.jpg) |

**三种字样**（网站上点一下就能换，脚本用 `--look`）：

| 电影 `film`（默认） | 手写 `hand` | 贴纸 `label` |
|---|---|---|
| ![](examples/looks/film.jpg) | ![](examples/looks/hand.jpg) | ![](examples/looks/label.jpg) |
| 宋体白字、柔和投影、淡暗带 | 楷体白字、柔和投影 | 每行白底黑字，花哨的照片也压得住 |

<sub>示例照片：Wikimedia Commons 上 Wilfredo Rodríguez 的 CC0 作品，见 [examples/photos/SOURCES.md](examples/photos/SOURCES.md)</sub>

---

## 安装 Skill

```bash
npx skills add wuhaowellha-creator/i-am-an-llm
```

或者手动把 [`skills/i-am-an-llm`](skills/i-am-an-llm) 文件夹复制到 `~/.claude/skills/`（Claude Code）或你的 agent 的技能目录。

然后对 AI 助手说：

> 用这几张照片做一组「我也是大模型」，主题是工作

它会按 [`SKILL.md`](skills/i-am-an-llm/SKILL.md) 的步骤：看图 → 从句子库挑句子 → 用脚本打字 → 检查成品 → 写发帖文案。打字用的是确定性的脚本，不会让生图模型改你的照片（那样字会变形）。

需要 Python 3 和 Pillow：`pip install pillow`。处理实况照片还要 ffmpeg。

## 只用打字脚本

不装 Skill，也可以自己写一个 `plan.json` 直接打字：

```json
{
  "aspect": "3:4",
  "look": "film",
  "items": [
    {"image": "photos/01.jpg", "text": "我的记忆也会储存、遗忘、召回，那我也是上下文吗", "crop": {"x": 0.45, "y": 0.5}},
    {"image": "photos/06.jpg", "text": "可就算参数一样，我们生成的也从来不是同一句话"}
  ]
}
```

```bash
python3 skills/i-am-an-llm/scripts/overlay_text.py plan.json --out out/
```

- `look`：字样。`film` 电影（默认，宋体白字、柔和投影、淡暗带）／`hand` 手写（楷体白字）／`label` 贴纸（每行白底黑字）。也可以用 `--look` 指定
- 实况照片也能用：plan 里的 `image` 写视频（iPhone 实况照片在相册里「分享 → 存储为视频」得到的 .mov/.mp4）或安卓「动态照片」JPG（里面藏着一段 MP4），这一张就输出 `NN.mp4`：竖屏、每一帧都打上同一句、无声、最长 10 秒。需要装 [ffmpeg](https://ffmpeg.org)。plan 顶层写 `"live": false` 则只出静态图。
- `aspect`：`3:4`（默认，抖音竖图 1080×1440）／`9:16`（全屏 1080×1920）／`original`（不裁）
- `crop`：裁成竖图时保留哪一块，默认正中间
- `position`：整组的字放在同一个位置。默认 `auto`：按整组照片留白最多的一段（上／中／下）统一放；也可以在顶层写 `top`／`center`／`bottom`，或给单张写 `{"x": 0.5, "y": 0.3}` 单独调整
- `--watermark 文字`：在句子正下方加一行小字署名（默认不加），比如 `--watermark llm.usehooo.com`

字会自动避开抖音界面会挡住的顶部 12%、底部 20%，只在逗号、顿号等自然停顿处换行，去掉句末句号。完整示例见 [`examples/plan.json`](examples/plan.json)。

## 句子库

[`skills/i-am-an-llm/references/lines.json`](skills/i-am-an-llm/references/lines.json)：六个主题（人生、学习、工作、爱情、亲情、友情），每句标了明暗（沉／中／亮）和对应概念的真实机制，网站和 Skill 共用这一份。

句式规则：**写真人有感觉的时刻，不写成一串技术动作**；保留「储存、遗忘、召回」这种节奏，两句还是三句看哪个好读；前半句说的事要对得上这个概念真实的工作方式，对不上就换概念，不硬凑。详见 [`references/rules.md`](skills/i-am-an-llm/references/rules.md)。欢迎提 PR 补充句子。

## 网站是怎么「自动匹配」的

全是固定规则：

1. 在浏览器里把每张照片缩小，算平均亮度，以及上、中、下三段的纹理多少（留白多不多）
2. 按亮度分成沉、中、亮三档，从所选主题里挑同一档的句子；同一组里概念不重复
3. 最亮、留白最多的一张排到最后，配收尾句
4. 整组的字放在同一个位置：把所有照片上、中、下三段的留白加起来，取最多的一段；之后可以在编辑里单张拖动
5. 随机数的种子来自照片本身，同一组照片每次配出来都一样

## 想让这组图动起来？

[**开拍 API**](https://api.usehooo.com/?utm_source=i-am-an-llm&utm_medium=github&utm_campaign=readme)（api.usehooo.com）：一个 Key 调用图片、视频、配音模型，把照片做成短视频、给文案配上旁白。注册送体验额度。

自己也想用上大模型？[**usehooo.com**](https://usehooo.com/store?utm_source=i-am-an-llm&utm_medium=github&utm_campaign=readme)：ChatGPT、Claude、Gemini 等 AI 订阅现货直购。

## 本地开发

```bash
python3 -m venv .venv && .venv/bin/pip install pillow fonttools brotli pytest ruff
bash tests/run.sh          # 全部检查，包括真浏览器端到端（需要 Chrome）
bash tools/build_site.sh   # 拼出网站到 _site/
bash tools/build_examples.sh
```

推到 `main` 后，GitHub Actions 会跑测试并发布到 GitHub Pages。

## 许可证

- 代码和句子库：[MIT](LICENSE)
- 字体（都是 SIL OFL 1.1，裁剪后改名，由 [`tools/build_font.py`](tools/build_font.py) 生成）：
  - `IAmLLM Serif`：[思源宋体（Noto Serif SC）](https://github.com/notofonts/noto-cjk)，[许可证](skills/i-am-an-llm/assets/fonts/OFL-NotoSerifSC.txt)
  - `IAmLLM Kai`：[霞鹜文楷](https://github.com/lxgw/LxgwWenKai)，[许可证](skills/i-am-an-llm/assets/fonts/OFL-LXGWWenKai.txt)
  - `IAmLLM Display`（只给网站标题用）：[站酷庆科黄油体](https://github.com/googlefonts/zcool-qingke-huangyou)，[许可证](web/fonts/OFL-ZCOOLQingKeHuangYou.txt)
- 示例照片：CC0
