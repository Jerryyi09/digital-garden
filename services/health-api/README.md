# 爱健康后端服务 (`garden-health-api`)

参考 `services/audiobook-sync` 架构，采用零外部依赖的 Python 3 标准库 + SQLite WAL 模式运行在 NUC 的 Docker `proxy_network` 内。

## 架构要点
- **鉴权与隐私隔离**：每个 `/health/v1/*` 请求均经 AList `/alist/api/me` 校验令牌并按 AList `user_id` 严格隔离；所有个人健康档案与原始 PDF/JPG/DOCX 仅存于 NUC `/home/hp/.local/share/garden-health/`，绝不进入 Git 仓库或 Cloudflare 静态页面。
- **Apple Health 自动同步**：提供独立随机 Bearer Token 鉴权的 `POST /health/v1/webhook/apple-health`，兼容 **Health Auto Export** 与 **iOS 快捷指令** JSON 推送。
- **LLM 接入（复用 Gushiwen / NUC 配置）**：在 `/home/hp/.local/share/garden-health/llm.env`（`chmod 600`）中配置与 `gushiwen` 一致的 OpenAI 兼容参数即启用真实大模型问答、饮食估算与报告 OCR；未配置时自动降级为基于真实 SQLite 数据的本地临床引擎：
  ```env
  LLM_API_BASE_URL=https://chatapi.weixin.qq.com/openai/v1/chat/completions
  LLM_API_KEY=<从 NUC /home/hp/.hermes/.env 的 WECHAT_API_KEY 复用>
  LLM_MODEL=Deepseek-v4-flash
  ```
- **SQLite 在线备份**：
  ```sh
  python3 ~/.local/lib/garden-health/backup.py ~/.local/share/garden-health/health.sqlite3 ~/.local/share/garden-health/backups/health-$(date +%Y%m%d-%H%M%S).sqlite3
  ```
