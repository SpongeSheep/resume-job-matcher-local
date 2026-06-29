(() => {
  if (document.getElementById("resume-matcher-capture")) return;

  const button = document.createElement("button");
  button.id = "resume-matcher-capture";
  button.type = "button";
  button.textContent = "导入匹配工具";
  Object.assign(button.style, {
    position: "fixed",
    right: "18px",
    bottom: "92px",
    zIndex: "2147483647",
    border: "0",
    borderRadius: "8px",
    background: "#177d72",
    color: "#fff",
    fontSize: "14px",
    fontWeight: "700",
    padding: "11px 14px",
    boxShadow: "0 10px 24px rgba(0, 0, 0, 0.18)",
    cursor: "pointer",
  });
  document.documentElement.appendChild(button);

  button.addEventListener("click", () => {
    const payload = extractBossJob();
    if (!payload.jobDescription || normalize(payload.jobDescription).length < 40) {
      setButtonState("未读到岗位内容", true);
      return;
    }

    setButtonState("正在导入...", false);
    chrome.runtime.sendMessage({ type: "boss-capture", payload }, (response) => {
      if (chrome.runtime.lastError) {
        setButtonState("导入失败", true);
        return;
      }
      if (!response?.ok) {
        setButtonState(response?.error || "请先启动本地服务", true);
        return;
      }
      setButtonState("已导入", false);
    });
  });

  function extractBossJob() {
    const title = firstText([
      ".job-primary .name",
      ".job-banner .name",
      ".job-name",
      "h1",
    ]);
    const salary = firstText([".job-primary .salary", ".salary"]);
    const company = firstText([
      ".sider-company-name",
      ".company-name",
      ".job-company",
      ".company-info .name",
    ]);
    const jobInfo = firstText([
      ".job-primary .info-primary",
      ".job-banner",
      ".job-detail-header",
    ]);
    const tags = Array.from(
      document.querySelectorAll(".job-tags span, .job-keyword-list span, .tag-list span, .job-tags li"),
    )
      .map((item) => clean(item.innerText))
      .filter(Boolean);
    const detail = extractDetailText();

    return {
      sourceName: "Boss直聘",
      sourceUrl: location.href,
      title: title || document.title.replace(/招聘.*$/g, "").trim(),
      company,
      salary,
      tags: unique(tags),
      rawJobInfo: clean(jobInfo),
      jobDescription: detail,
    };
  }

  function extractDetailText() {
    const selectors = [
      ".job-sec-text",
      ".job-detail-section",
      ".job-detail",
      ".detail-content",
      "[class*='job-detail']",
    ];
    for (const selector of selectors) {
      const nodes = Array.from(document.querySelectorAll(selector));
      const text = nodes.map((node) => clean(node.innerText)).filter(Boolean).join("\n");
      if (normalize(text).length > 40 && /岗位|职位|任职|职责|要求/.test(text)) {
        return trimToCoreJobText(text);
      }
    }

    const bodyText = clean(document.body.innerText);
    const start = bodyText.indexOf("职位描述");
    if (start < 0) return "";
    const stopWords = ["竞争力分析", "BOSS 安全提示", "公司介绍", "工商信息", "工作地址", "更多职位"];
    let end = bodyText.length;
    for (const word of stopWords) {
      const index = bodyText.indexOf(word, start + 4);
      if (index > start && index < end) end = index;
    }
    return trimToCoreJobText(bodyText.slice(start, end));
  }

  function trimToCoreJobText(text) {
    const value = clean(text);
    const markers = [
      "【岗位职责】",
      "岗位职责",
      "【工作职责】",
      "工作职责",
      "【工作内容】",
      "工作内容",
      "【职位职责】",
      "职位职责",
      "【职位描述】",
      "职位描述",
      "【任职要求】",
      "任职要求",
      "【职位要求】",
      "职位要求",
    ];
    let start = -1;
    for (const marker of markers) {
      const index = value.indexOf(marker);
      if (index >= 0) {
        start = index;
        break;
      }
    }
    const trimmed = start >= 0 ? value.slice(start) : value;
    return clean(
      trimmed
        .replace(/^职位描述\s*/i, "")
        .replace(/^岗位描述\s*/i, ""),
    );
  }

  function firstText(selectors) {
    for (const selector of selectors) {
      const node = document.querySelector(selector);
      const text = clean(node?.innerText || node?.textContent || "");
      if (text) return text;
    }
    return "";
  }

  function setButtonState(text, isError) {
    button.textContent = text;
    button.style.background = isError ? "#b13a2d" : "#177d72";
    window.setTimeout(() => {
      button.textContent = "导入匹配工具";
      button.style.background = "#177d72";
    }, isError ? 2200 : 1400);
  }

  function clean(value) {
    return String(value || "")
      .replace(/\r/g, "\n")
      .replace(/[ \t\f\v]+/g, " ")
      .replace(/\n\s+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function normalize(value) {
    return clean(value).replace(/\s/g, "");
  }

  function unique(values) {
    return Array.from(new Set(values));
  }
})();
