"""Static-scan BINARY with a local MobSF server and gate on its scorecard."""

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


def request(url, key, data=None, files=None, timeout=60):
    headers = {"X-Mobsf-Api-Key": key}
    body = None
    if files:
        boundary = uuid.uuid4().hex
        name, payload = files
        body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
                f"filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\n").encode()
        body += payload + f"\r\n--{boundary}--\r\n".encode()
        headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
    elif data is not None:
        body = urllib.parse.urlencode(data).encode()
    req = urllib.request.Request(url, data=body, headers=headers, method="POST" if body else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def wait_until_up(base, key, deadline_seconds):
    deadline = time.monotonic() + deadline_seconds
    while True:
        try:
            request(f"{base}/api/v1/scans", key, timeout=10)
            return
        except urllib.error.HTTPError:
            return  # any HTTP reply, even an error status, means the server is up
        except (urllib.error.URLError, ConnectionError, TimeoutError) as error:
            if time.monotonic() > deadline:
                raise RuntimeError(f"MobSF did not answer within {deadline_seconds}s: {error}") from error
            time.sleep(5)


def summarise(scorecard):
    """Return (summary line, high-severity titles); raise ValueError on a scorecard it cannot read."""
    high, score = scorecard.get("high"), scorecard.get("security_score")
    if not isinstance(high, list) or not isinstance(score, (int, float)):
        raise ValueError(f"unreadable MobSF scorecard: {json.dumps(scorecard)[:300]}")
    titles = [item.get("title", str(item)) if isinstance(item, dict) else str(item) for item in high]
    summary = f"MobSF security score {score}: {len(titles)} high, {len(scorecard.get('warning') or [])} warning"
    return summary, titles


def main():
    base = os.environ.get("MOBSF_URL", "http://127.0.0.1:8000")
    key = os.environ["MOBSF_API_KEY"]
    binary = os.environ["BINARY"]
    out = os.environ["REPORT_DIR"]
    fail_on_high = os.environ.get("FAIL_ON_HIGH") == "true"

    wait_until_up(base, key, int(os.environ.get("STARTUP_SECONDS", "300")))
    with open(binary, "rb") as f:
        upload = json.loads(request(f"{base}/api/v1/upload", key, files=(os.path.basename(binary), f.read())))
    scan_hash = upload.get("hash")
    if not scan_hash:
        print(f"::error::MobSF rejected the upload of {binary}: {json.dumps(upload)[:300]}")
        return 1
    report = request(f"{base}/api/v1/scan", key, data={"hash": scan_hash}, timeout=1800)
    scorecard_raw = request(f"{base}/api/v1/scorecard", key, data={"hash": scan_hash})

    os.makedirs(out, exist_ok=True)
    for name, content in (("mobsf-report.json", report), ("mobsf-scorecard.json", scorecard_raw)):
        with open(os.path.join(out, name), "wb") as f:
            f.write(content)

    try:
        summary, high = summarise(json.loads(scorecard_raw))
    except ValueError as error:
        print(f"::error::{error}")
        return 1
    failed = bool(high) and fail_on_high
    print(summary)
    for title in high:
        print(f"{'::error::' if failed else ''}high: {title}")
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if step_summary:
        with open(step_summary, "a") as f:
            f.write(f"### {summary}\n" + "".join(f"- high: {title}\n" for title in high))
    if failed:
        print("::error::MobSF reported high-severity findings and fail-on-high is set")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
