"""
测试环境变量配置
"""

import os
from dotenv import load_dotenv

# 加载 .env 文件
load_dotenv()

print("=" * 50)
print("环境变量配置检查")
print("=" * 50)

# 检查 AI 配置（仅支持 DeepSeek）
ai_api_key = os.getenv("AI_API_KEY")
ai_model = os.getenv("AI_MODEL")

print(f"AI_API_KEY: {'[OK] 已配置' if ai_api_key else '[FAIL] 未配置'}")
if ai_api_key:
    print(f"  密钥前缀: {ai_api_key[:10]}...")

print(f"AI_MODEL: {ai_model or '[未设置] 使用默认 deepseek-flash'}")
print("AI 服务: DeepSeek（固定）")

print("=" * 50)

# 测试 AI 连接
if ai_api_key:
    print("\n测试 AI 连接...")
    try:
        from ai_analyzer import AIAnalyzer

        analyzer = AIAnalyzer(api_key=ai_api_key)
        print(f"[OK] AI 分析器初始化成功")
        print(f"  服务: DeepSeek")
        print(f"  模型: {analyzer.model}")

    except Exception as e:
        print(f"[FAIL] AI 分析器初始化失败: {e}")
else:
    print("\n[WARN]  跳过 AI 连接测试（AI_API_KEY 未配置）")

print("=" * 50)
