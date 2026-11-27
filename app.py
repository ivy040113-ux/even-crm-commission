"""启动入口：python3 app.py  → 打开 http://127.0.0.1:8765"""
from backend.api import serve

if __name__ == "__main__":
    serve()
