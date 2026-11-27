"""全局配置：环境变量 + 本地 .env 文件加载（不依赖第三方库）。"""
from __future__ import annotations

import os
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = APP_DIR / "data"
WEB_DIR = APP_DIR / "web"
DATA_DIR.mkdir(exist_ok=True)


def _load_dotenv() -> None:
    """从项目根目录的 .env 读取 KEY=VALUE，已存在的环境变量优先，不覆盖。"""
    env_file = APP_DIR / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


_load_dotenv()

# ---- OpenAPI 接入参数 ----
BASE_URL = os.environ.get("CRM_BASE_URL", "https://ae-openapi.feishu.cn")
NAMESPACE = os.environ.get("CRM_NAMESPACE", "package_c528e4__c")
CLIENT_ID = os.environ.get("CRM_CLIENT_ID", "")
CLIENT_SECRET = os.environ.get("CRM_CLIENT_SECRET", "")

# ---- 本地服务 / 存储 ----
HTTP_HOST = os.environ.get("CRM_HTTP_HOST", "127.0.0.1")
HTTP_PORT = int(os.environ.get("CRM_HTTP_PORT", "8765"))
DB_PATH = Path(os.environ.get("CRM_DB_PATH", str(DATA_DIR / "commission.db")))

# ---- 业务参数 ----
# 佣金计算金额币种：USD（跨币种可比）；如需原币把它改成 FCY。
COMMISSION_CURRENCY = os.environ.get("CRM_COMMISSION_CURRENCY", "USD").upper()
PAGE_SIZE = int(os.environ.get("CRM_PAGE_SIZE", "100"))
REQUEST_INTERVAL = float(os.environ.get("CRM_REQUEST_INTERVAL", "0.28"))  # 秒，规避限流

# 同步对象与其主键字段
SYNC_OBJECTS = ["order", "order_details", "sales_staff", "customer"]


def has_credentials() -> bool:
    return bool(CLIENT_ID and CLIENT_SECRET)
