from pathlib import Path
for line in Path("/home/ubuntu/dev/app/.env").read_text().splitlines():
    if not line or line.startswith("#") or "=" not in line:
        continue
    k, v = line.split("=", 1)
    val = v.strip().strip("\"'")
    kl = k.lower()
    if any(x in kl for x in [
        "stripe", "mock", "video", "ai", "openai", "wave", "kling", "minimax",
        "grok", "provider", "webhook", "gemini", "qwen", "text", "auth", "secret",
    ]):
        print(k, "EMPTY" if not val else "set", len(val))
