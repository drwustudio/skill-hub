# Skill Hub

Skill 越裝越多，就忘了手上有哪些、哪個是最新版、哪個早就沒在用。Skill Hub 讀你本機的資料，產生一頁儀表板。

![儀表板畫面（示範資料）](docs/dashboard.png)

- **看用途**：每個 skill 做什麼、怎麼觸發
- **看版本**：從 git 歷史整理版本紀錄
- **看使用**：Claude Code、Codex、Antigravity 最近用幾次、用在哪些專案
- **看健檢**：該更新、很久沒用、還沒做資安檢查的項目
- 資料只留在本機，不改你的 skill 資料夾

## 安裝

需要 Node.js 20 以上與 git，不需要 `npm install`（統計 Antigravity 需要 Node.js 22.5 以上）。

```bash
git clone https://github.com/drwustudio/skill-hub.git
cd skill-hub
node bin/skill-hub.mjs init
```

`init` 會找出你的 skill 資料夾，問幾個問題後寫出設定檔。

## 使用

```bash
node bin/skill-hub.mjs build --open
```

之後要更新，Windows 雙擊 `scripts/update-dashboard.cmd`，macOS／Linux 執行 `scripts/update-dashboard.sh`。

想先試試看：`npm run demo`，用假資料產生 `out/demo/index.html`。

進階設定參考 `skill-hub.config.example.json`。

## 授權

MIT
