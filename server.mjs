import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5177);
const PUBLIC_DIR = path.join(__dirname, "public");
const JOBS_DIR = path.join(__dirname, "data", "jobs");
const PRIVATE_DIR = path.join(__dirname, "data", "private");
const CAPTURES_DIR = path.join(PRIVATE_DIR, "browser-captures");
const DEFAULT_RESUME_FILE = path.join(PRIVATE_DIR, "default-resume.pdf");
const DEFAULT_RESUME_META_FILE = path.join(PRIVATE_DIR, "default-resume.json");
const MAX_UPLOAD_BYTES = 35 * 1024 * 1024;
const MAX_JSON_BYTES = 128 * 1024;
const NOTE_WIDTH = 190;
const MAP_GAP_WIDTH = 140;
const MAP_PANEL_WIDTH = 390;

const require = createRequire(import.meta.url);
const { PDFDocument, rgb } = require("pdf-lib");
const sharp = require("sharp");
const docx = require("docx");
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");

const {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  AlignmentType,
} = docx;

const jobs = new Map();

await fsp.mkdir(JOBS_DIR, { recursive: true });
await fsp.mkdir(PRIVATE_DIR, { recursive: true });
await fsp.mkdir(CAPTURES_DIR, { recursive: true });

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "OPTIONS" && url.pathname.startsWith("/api/browser-captures")) {
      return sendCorsJson(res, {}, 204);
    }

    if (req.method === "POST" && url.pathname === "/api/jobs") {
      return await handleCreateJob(req, res);
    }

    if (req.method === "POST" && url.pathname === "/api/intros") {
      return await handleCreateIntro(req, res);
    }

    if (req.method === "POST" && url.pathname === "/api/browser-captures") {
      return await handleCreateBrowserCapture(req, res);
    }

    if (req.method === "GET" && url.pathname === "/api/default-resume") {
      return await handleDefaultResumeStatus(req, res);
    }

    if (req.method === "POST" && url.pathname === "/api/default-resume") {
      return await handleSaveDefaultResume(req, res);
    }

    if (req.method === "GET" && url.pathname === "/api/browser-captures/latest") {
      return await handleLatestBrowserCapture(req, res);
    }

    const captureMatch = url.pathname.match(/^\/api\/browser-captures\/([^/]+)$/);
    if (req.method === "GET" && captureMatch) {
      return await handleGetBrowserCapture(req, res, captureMatch[1]);
    }

    if (req.method === "GET" && url.pathname === "/api/history") {
      return sendJson(res, await readHistory());
    }

    const jobMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (req.method === "GET" && jobMatch) {
      return sendJson(res, await readJobMeta(jobMatch[1]));
    }

    const fileMatch = url.pathname.match(/^\/api\/files\/([^/]+)\/([^/]+)$/);
    if (req.method === "GET" && fileMatch) {
      return sendJobFile(res, fileMatch[1], decodeURIComponent(fileMatch[2]));
    }

    return serveStatic(req, res, url);
  } catch (error) {
    console.error(error);
    return sendJson(
      res,
      { error: error.message || "服务内部错误" },
      error.statusCode || 500,
    );
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Resume matcher running at http://127.0.0.1:${PORT}`);
});

async function handleCreateJob(req, res) {
  const { jobDescription, modelConfig, pdfPart } = await readUploadPayload(req);

  const jobId = createJobId();
  const jobDir = path.join(JOBS_DIR, jobId);
  await fsp.mkdir(jobDir, { recursive: true });
  await fsp.writeFile(path.join(jobDir, "job.txt"), jobDescription);
  await fsp.writeFile(path.join(jobDir, "original.pdf"), pdfPart.data);

  const meta = {
    id: jobId,
    createdAt: new Date().toISOString(),
    status: "queued",
    progress: 5,
    message: "任务已创建，等待处理。",
    taskType: "match",
    provider: modelConfig.provider,
    model: modelConfig.model,
    originalFilename: pdfPart.filename,
    files: {
      original: `/api/files/${jobId}/original.pdf`,
    },
  };
  jobs.set(jobId, meta);
  await writeJobMeta(jobId, meta);

  setTimeout(() => {
    processJob(jobId, jobDescription, pdfPart.data, modelConfig).catch((error) => {
      console.error(error);
    });
  }, 0);

  return sendJson(res, { jobId });
}

async function handleCreateIntro(req, res) {
  const { jobDescription, modelConfig, pdfPart } = await readUploadPayload(req);
  const jobId = createJobId();
  const jobDir = path.join(JOBS_DIR, jobId);
  await fsp.mkdir(jobDir, { recursive: true });
  await fsp.writeFile(path.join(jobDir, "job.txt"), jobDescription);
  await fsp.writeFile(path.join(jobDir, "original.pdf"), pdfPart.data);

  const baseMeta = {
    id: jobId,
    createdAt: new Date().toISOString(),
    taskType: "intro",
    status: "processing",
    progress: 30,
    message: "正在生成介绍语。",
    provider: modelConfig.provider,
    model: modelConfig.model,
    originalFilename: pdfPart.filename,
    files: {
      original: `/api/files/${jobId}/original.pdf`,
    },
  };
  await writeJobMeta(jobId, baseMeta);

  try {
    const resume = await extractResumeText(pdfPart.data);
    if (normalizeSearchText(resume.text).length < 80) {
      throw new Error("当前 PDF 可能是扫描件或文字过少，v1 暂不支持。请上传可复制文字的简历 PDF。");
    }
    const recruiterIntro = await generateRecruiterIntro({
      jobDescription,
      resumeText: resume.text,
      report: null,
      modelConfig,
    });
    await fsp.writeFile(path.join(jobDir, "intro.txt"), recruiterIntro);
    const meta = {
      ...baseMeta,
      status: "done",
      progress: 100,
      message: "介绍语生成完成。",
      recruiterIntro,
      updatedAt: new Date().toISOString(),
    };
    await writeJobMeta(jobId, meta);
    return sendJson(res, meta);
  } catch (error) {
    const meta = {
      ...baseMeta,
      status: "failed",
      progress: 100,
      message: error.message || "介绍语生成失败。",
      error: error.message || "介绍语生成失败。",
      updatedAt: new Date().toISOString(),
    };
    await writeJobMeta(jobId, meta);
    return sendJson(res, meta, 500);
  }
}

async function handleCreateBrowserCapture(req, res) {
  const payload = await readJsonPayload(req);
  const jobDescription = stringValue(payload.jobDescription);
  if (normalizeSearchText(jobDescription).length < 40) {
    throw Object.assign(new Error("没有读取到足够的岗位描述文本，请确认当前页面是 Boss 岗位详情页。"), { statusCode: 400 });
  }

  const captureId = createCaptureId();
  const capture = {
    id: captureId,
    createdAt: new Date().toISOString(),
    sourceName: stringValue(payload.sourceName) || "Boss直聘",
    sourceUrl: stringValue(payload.sourceUrl),
    title: stringValue(payload.title) || "Boss 岗位",
    company: stringValue(payload.company),
    jobDescription,
  };
  await fsp.mkdir(CAPTURES_DIR, { recursive: true });
  await fsp.writeFile(
    path.join(CAPTURES_DIR, `${captureId}.json`),
    JSON.stringify(capture, null, 2),
  );
  return sendCorsJson(res, capture);
}

async function handleLatestBrowserCapture(req, res) {
  const captures = await listBrowserCaptures();
  if (!captures.length) {
    return sendJson(res, { error: "还没有从 Chrome 导入过岗位内容。" }, 404);
  }
  return sendJson(res, captures[0]);
}

async function handleGetBrowserCapture(req, res, captureId) {
  if (!/^[a-zA-Z0-9-]+$/.test(captureId)) {
    return sendJson(res, { error: "导入记录 ID 不正确。" }, 400);
  }
  try {
    const capture = JSON.parse(
      await fsp.readFile(path.join(CAPTURES_DIR, `${captureId}.json`), "utf8"),
    );
    return sendJson(res, capture);
  } catch {
    return sendJson(res, { error: "没有找到这次 Chrome 导入记录。" }, 404);
  }
}

async function listBrowserCaptures() {
  let entries = [];
  try {
    entries = await fsp.readdir(CAPTURES_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const captures = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      captures.push(JSON.parse(await fsp.readFile(path.join(CAPTURES_DIR, entry.name), "utf8")));
    } catch {
      // Ignore incomplete capture files.
    }
  }
  return captures.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function handleDefaultResumeStatus(req, res) {
  const defaultResume = await readDefaultResume();
  return sendJson(res, {
    configured: Boolean(defaultResume),
    filename: defaultResume?.filename || "",
    updatedAt: defaultResume?.updatedAt || "",
  });
}

async function handleSaveDefaultResume(req, res) {
  const contentType = req.headers["content-type"] || "";
  const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/)?.[1] ||
    contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/)?.[2];
  if (!boundary) {
    throw Object.assign(new Error("上传格式不正确：缺少 multipart boundary"), { statusCode: 400 });
  }

  const body = await readBody(req, MAX_UPLOAD_BYTES);
  const parts = parseMultipart(body, boundary);
  const pdfPart = parts.find((part) => part.name === "resumePdf");
  if (!pdfPart?.filename || !pdfPart.data?.length) {
    throw Object.assign(new Error("请先选择一个 PDF 简历文件。"), { statusCode: 400 });
  }
  if (!pdfPart.filename.toLowerCase().endsWith(".pdf")) {
    throw Object.assign(new Error("当前只支持 PDF 简历文件。"), { statusCode: 400 });
  }

  await fsp.mkdir(PRIVATE_DIR, { recursive: true });
  await fsp.writeFile(DEFAULT_RESUME_FILE, pdfPart.data);
  const meta = {
    filename: pdfPart.filename,
    updatedAt: new Date().toISOString(),
  };
  await fsp.writeFile(DEFAULT_RESUME_META_FILE, JSON.stringify(meta, null, 2));
  return sendJson(res, {
    configured: true,
    ...meta,
  });
}

async function readDefaultResume() {
  try {
    const data = await fsp.readFile(DEFAULT_RESUME_FILE);
    let meta = {};
    try {
      meta = JSON.parse(await fsp.readFile(DEFAULT_RESUME_META_FILE, "utf8"));
    } catch {
      meta = {};
    }
    return {
      data,
      filename: stringValue(meta.filename) || "默认简历.pdf",
      updatedAt: stringValue(meta.updatedAt),
    };
  } catch {
    return null;
  }
}

async function readUploadPayload(req) {
  const contentType = req.headers["content-type"] || "";
  const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/)?.[1] ||
    contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/)?.[2];
  if (!boundary) {
    throw Object.assign(new Error("上传格式不正确：缺少 multipart boundary"), { statusCode: 400 });
  }

  const body = await readBody(req, MAX_UPLOAD_BYTES);
  const parts = parseMultipart(body, boundary);
  const jobDescription = stringField(parts, "jobDescription").trim();
  const modelConfig = {
    provider: stringField(parts, "provider").trim() || "deepseek",
    baseUrl: stringField(parts, "baseUrl").trim() || "https://api.deepseek.com",
    apiKey: stringField(parts, "apiKey").trim(),
    model: stringField(parts, "model").trim() || "deepseek-chat",
  };
  let pdfPart = parts.find((part) => part.name === "resumePdf");

  if (!jobDescription) {
    throw Object.assign(new Error("请先粘贴岗位描述。"), { statusCode: 400 });
  }
  if (!pdfPart?.filename || !pdfPart.data?.length) {
    const defaultResume = await readDefaultResume();
    if (!defaultResume) {
      throw Object.assign(new Error("请上传标准版简历 PDF，或先保存一份默认简历。"), { statusCode: 400 });
    }
    pdfPart = {
      name: "resumePdf",
      filename: defaultResume.filename,
      contentType: "application/pdf",
      data: defaultResume.data,
      isDefault: true,
    };
  }
  if (!pdfPart.filename.toLowerCase().endsWith(".pdf")) {
    throw Object.assign(new Error("当前只支持 PDF 简历文件。"), { statusCode: 400 });
  }

  return { jobDescription, modelConfig, pdfPart };
}

async function processJob(jobId, jobDescription, pdfBuffer, modelConfig) {
  try {
    await patchJobMeta(jobId, {
      status: "processing",
      progress: 18,
      message: "正在读取简历 PDF 文本。",
    });

    const resume = await extractResumeText(pdfBuffer);
    if (normalizeSearchText(resume.text).length < 80) {
      throw new Error("当前 PDF 可能是扫描件或文字过少，v1 暂不支持。请上传可复制文字的简历 PDF。");
    }

    await patchJobMeta(jobId, {
      progress: 38,
      message: "正在调用模型对照岗位要求和简历内容。",
    });

    const report = await buildMatchReport(jobDescription, resume.text, modelConfig);
    report.matches = sanitizeMatches(report.matches);
    report.matchSummary = buildMatchSummary(report, jobDescription);

    await patchJobMeta(jobId, {
      progress: 70,
      message: "正在生成简历-JD 连线匹配图 PDF。",
    });

    const matchMapPdf = await createMatchMapPdf(
      pdfBuffer,
      resume.pages,
      report,
      resume.text,
      jobDescription,
    );

    const jobDir = path.join(JOBS_DIR, jobId);
    await fsp.writeFile(
      path.join(jobDir, "match-report.json"),
      JSON.stringify(report, null, 2),
    );
    await fsp.writeFile(path.join(jobDir, "match-map.pdf"), matchMapPdf);

    await patchJobMeta(jobId, {
      status: "done",
      progress: 100,
      message: "生成完成。",
      files: {
        original: `/api/files/${jobId}/original.pdf`,
        report: `/api/files/${jobId}/match-report.json`,
        matchMap: `/api/files/${jobId}/match-map.pdf`,
      },
      summary: {
        strong: report.matches.filter((match) => match.level === "strong").length,
        weak: report.matches.filter((match) => match.level === "weak").length,
      },
      matchSummary: report.matchSummary,
    });
  } catch (error) {
    await patchJobMeta(jobId, {
      status: "failed",
      progress: 100,
      message: error.message || "生成失败。",
      error: error.message || "生成失败。",
    });
  }
}

async function extractResumeText(pdfBuffer) {
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    disableWorker: true,
    useSystemFonts: true,
  });
  const doc = await loadingTask.promise;
  const pages = [];
  const pageTexts = [];

  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
    const page = await doc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent({ includeMarkedContent: false });
    const items = content.items
      .filter((item) => item.str && item.str.trim())
      .map((item, index) => {
        const transform = item.transform || [1, 0, 0, 1, 0, 0];
        const height = Math.max(
          Math.abs(item.height || transform[3] || 10),
          Math.abs(transform[3] || 10),
          7,
        );
        return {
          index,
          str: item.str,
          x: Number(transform[4] || 0),
          y: Number(transform[5] || 0),
          width: Math.max(Number(item.width || 0), 2),
          height,
        };
      });
    const text = items.map((item) => item.str).join(" ");
    pages.push({
      pageIndex: pageNumber - 1,
      width: viewport.width,
      height: viewport.height,
      text,
      items,
    });
    pageTexts.push(text);
  }

  return {
    text: pageTexts.join("\n\n"),
    pages,
  };
}

async function buildMatchReport(jobDescription, resumeText, modelConfig) {
  if (modelConfig.provider === "local-demo") {
    return buildLocalDemoReport(jobDescription, resumeText);
  }
  if (!modelConfig.apiKey) {
    throw new Error("缺少模型 API Key。请填写 DeepSeek/Kimi/GLM 等 OpenAI-compatible 接口密钥，或选择 local-demo 试跑。");
  }
  if (!modelConfig.baseUrl) {
    throw new Error("缺少模型 base URL。");
  }

  const endpoint = `${modelConfig.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${modelConfig.apiKey}`,
    },
    body: JSON.stringify({
      model: modelConfig.model,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content:
            "你是严谨的中文招聘简历匹配助手。只能基于简历原文已有事实输出，不得编造经历、技能、公司、数字或成果。必须返回 JSON，不要 Markdown。",
        },
        {
          role: "user",
          content: buildModelPrompt(jobDescription, resumeText),
        },
      ],
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`模型接口请求失败：${response.status} ${detail.slice(0, 300)}`);
  }

  const payload = await response.json();
  const content = payload.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("模型返回为空，未生成匹配报告。");
  }

  return parseModelJson(content);
}

async function generateRecruiterIntro({ jobDescription, resumeText, report, modelConfig }) {
  const roleDirection = inferRoleDirection(jobDescription);
  if (modelConfig.provider === "local-demo") {
    return enforceIntroRules(buildLocalDemoIntro(jobDescription, resumeText, report), roleDirection);
  }
  if (!modelConfig.apiKey) {
    throw new Error("缺少模型 API Key。请填写 DeepSeek/Kimi/GLM 等 OpenAI-compatible 接口密钥，或选择 local-demo 试跑。");
  }
  if (!modelConfig.baseUrl) {
    throw new Error("缺少模型 base URL。");
  }

  const endpoint = `${modelConfig.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${modelConfig.apiKey}`,
    },
    body: JSON.stringify({
      model: modelConfig.model,
      temperature: 0.35,
      messages: [
        {
          role: "system",
          content:
            "你是严谨的中文求职沟通文案助手。只能基于简历原文已有事实写作，不得编造经历、技能、公司、数字或成果。",
        },
        {
          role: "user",
          content: buildIntroPrompt(jobDescription, resumeText, report, roleDirection),
        },
      ],
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`模型接口请求失败：${response.status} ${detail.slice(0, 300)}`);
  }

  const payload = await response.json();
  const content = payload.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("模型返回为空，未生成介绍语。");
  }
  return enforceIntroRules(content, roleDirection);
}

function buildIntroPrompt(jobDescription, resumeText, report, roleDirection) {
  const evidence = report?.matches
    ?.slice(0, 12)
    .map((match) => `- ${match.reason}｜简历证据：${match.resumeSnippet}`)
    .join("\n") || "";
  const personalFeatures = buildPersonalFeatureHint(jobDescription);
  return `请基于岗位描述和简历原文，写一段发给招聘者的自我介绍语。

硬性要求：
1. 必须以“你好”开头。
2. 第一句不要讲学校、学历、专业这类背景，直接讲最符合岗位的经历或能力。
3. 语言平白易读，不要像公文，不要堆砌术语。
4. 不设硬性字数上限，但要保持简洁、易读，避免冗长。
5. 只能基于简历原文和匹配证据，不得编造经历、技能、公司、数字或成果。
6. 候选人补充特色信息只有在岗位相关时才自然加入；不相关时忽略，不要生硬插入。
7. 结尾必须一字不差是：${buildIntroEnding(roleDirection)}
8. 只输出介绍语正文，不要标题、解释、引号或项目符号。

候选人补充特色信息：
${personalFeatures}

岗位描述：
${jobDescription}

匹配证据：
${evidence || "暂无结构化匹配证据，请直接从简历原文中寻找最贴近岗位的经历。"}

简历原文：
${resumeText.slice(0, 30000)}`;
}

function buildLocalDemoIntro(jobDescription, resumeText, report) {
  const roleDirection = inferRoleDirection(jobDescription);
  const evidence = report?.matches?.[0]?.resumeSnippet ||
    resumeText
      .split(/\n|。|；|;/)
      .map((line) => line.trim())
      .find((line) => line.length >= 18) ||
    "我有与岗位相关的项目和执行经历";
  const keywords = extractKeywords(jobDescription).slice(0, 4).join("、");
  const feature = pickRelevantPersonalFeature(jobDescription);
  const featureText = feature ? `此外，${feature}，也能帮助我更快理解相关用户和内容场景。` : "";
  return `你好，我过往经历中有和${keywords || "岗位需求"}相关的实践，例如${evidence.slice(0, 70)}，能较快理解任务目标并推进执行，也能配合团队完成沟通、整理和落地工作。${featureText}${buildIntroEnding(roleDirection)}`;
}

function enforceIntroRules(rawIntro, roleDirection = "该岗位方向") {
  const ending = buildIntroEnding(roleDirection);
  const oldEnding = "对你发布的岗位非常感兴趣，可尽快到岗，至少实习4个月，谢谢！";
  let intro = stringValue(rawIntro)
    .replace(/^```(?:text)?/i, "")
    .replace(/```$/i, "")
    .replace(/^["“”'‘’]+|["“”'‘’]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const helloIndex = intro.indexOf("你好");
  if (helloIndex > 0) intro = intro.slice(helloIndex);
  if (!intro.startsWith("你好")) intro = `你好，${intro}`;
  if (intro.includes(oldEnding)) {
    intro = intro.replace(oldEnding, ending);
  }
  const endingIndex = intro.indexOf(ending);
  if (endingIndex >= 0) {
    intro = intro.slice(0, endingIndex + ending.length);
  } else {
    intro = `${intro.replace(/[。！!，,；; ]+$/g, "")}。${ending}`;
  }
  return intro;
}

function buildPersonalFeatureHint(jobDescription) {
  const relevant = [];
  const job = stringValue(jobDescription);
  if (/产品|用户|增长|运营|体验|社区|内容平台|运动|户外|篮球|体育|健身|鞋服|装备/i.test(job)) {
    relevant.push("我有 10 年以上篮球运动经验，对运动户外相关产品很有兴趣。");
  }
  if (/视频|剪辑|vlog|拍摄|内容|新媒体|短视频|小红书|抖音|社媒|创作|影像|相机|剪映|CapCut/i.test(job)) {
    relevant.push("我平时喜欢拍摄、剪辑视频和 vlog。");
  }
  return relevant.length
    ? relevant.join("\n")
    : "岗位如果与产品、运动户外、视频拍摄剪辑、vlog、内容平台或社媒运营相关，可自然使用：我有 10 年以上篮球运动经验，对运动户外相关产品很有兴趣；我平时喜欢拍摄、剪辑视频和 vlog。不相关则忽略。";
}

function pickRelevantPersonalFeature(jobDescription) {
  const job = stringValue(jobDescription);
  const features = [];
  if (/运动|户外|篮球|体育|健身|鞋服|装备|产品|用户|体验/i.test(job)) {
    features.push("我有 10 年以上篮球运动经验，对运动户外相关产品很有兴趣");
  }
  if (/视频|剪辑|vlog|拍摄|内容|新媒体|短视频|小红书|抖音|社媒|创作|影像|相机|剪映|CapCut/i.test(job)) {
    features.push("我平时喜欢拍摄、剪辑视频和 vlog");
  }
  return features.join("；");
}

function buildIntroEnding(roleDirection) {
  return `对贵司${roleDirection}很有兴趣，可尽快到岗，至少实习4个月，希望能看到我的简历，谢谢！`;
}

function inferRoleDirection(jobDescription) {
  const lines = stringValue(jobDescription)
    .split(/\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const titleCandidate =
    lines.find((line) => isLikelyRoleTitle(line)) ||
    lines.find((line) => isMeaningfulRoleLine(line));
  let role = titleCandidate || "";
  role = role
    .replace(/职位\s*ID[:：].*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (role.includes("-")) role = role.split("-")[0].trim();
  if (role.includes("—")) role = role.split("—")[0].trim();
  if (role.includes("｜")) role = role.split("｜")[0].trim();
  role = role.replace(/[（(].*?[）)]/g, "").trim();
  if (!role || role.length > 28) return "该岗位方向";
  return role.endsWith("方向") ? role : `${role}方向`;
}

function cleanRoleLine(line) {
  return stringValue(line)
    .replace(/^[【\[\(（{「『<《]+|[】\]\)）}」』>》]+$/g, "")
    .replace(/^#+\s*/, "")
    .trim();
}

function isMeaningfulRoleLine(line) {
  const clean = cleanRoleLine(line);
  if (!clean) return false;
  if (/^职位\s*ID[:：]/i.test(clean)) return false;
  if (/^(深圳|北京|上海|广州|杭州|实习|全职|兼职|日常实习|市场|产品|运营)$/.test(clean)) return false;
  if (/^(职位描述|职位要求|任职要求|岗位职责|工作内容|团队介绍|岗位亮点|关于我们)$/.test(clean)) return false;
  if (/^[\d]+[、.．]/.test(clean)) return false;
  return clean.length <= 32;
}

function isLikelyRoleTitle(line) {
  const clean = cleanRoleLine(line);
  if (!isMeaningfulRoleLine(clean)) return false;
  return /实习|产品经理|运营|市场|营销|品牌|策划|设计|分析|增长|管培|经理|专员|助理|PM|intern/i.test(clean);
}

function trimIntroBySentence(intro, ending, maxLength) {
  const prefixBudget = Math.max(0, maxLength - [...ending].length - 1);
  let rawPrefix = intro
    .replace(ending, "")
    .replace(/[。！!，,；; ]+$/g, "")
    .trim();
  const lastSentenceEnd = Math.max(
    rawPrefix.lastIndexOf("。"),
    rawPrefix.lastIndexOf("！"),
    rawPrefix.lastIndexOf("!"),
    rawPrefix.lastIndexOf("？"),
    rawPrefix.lastIndexOf("?"),
    rawPrefix.lastIndexOf("；"),
    rawPrefix.lastIndexOf(";"),
  );
  if (lastSentenceEnd >= 0 && lastSentenceEnd < rawPrefix.length - 1) {
    rawPrefix = rawPrefix.slice(0, lastSentenceEnd + 1);
  }
  const sentences = rawPrefix
    .split(/(?<=[。！？!?；;])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  let prefix = "";

  for (const sentence of sentences) {
    const candidate = `${prefix}${sentence}`;
    if ([...candidate].length <= prefixBudget) {
      prefix = candidate;
    } else {
      break;
    }
  }

  if (!prefix) {
    prefix = [...rawPrefix]
      .slice(0, prefixBudget)
      .join("")
      .replace(/[，,；;、：: ]+[^，,；;、：:。！？!?]*$/g, "")
      .replace(/[，,；;、：: ]+$/g, "");
  }

  if (!prefix.endsWith("。") && !prefix.endsWith("！") && !prefix.endsWith("!")) {
    prefix = `${prefix.replace(/[，,；;、 ]+$/g, "")}。`;
  }
  return `${prefix}${ending}`;
}

function buildModelPrompt(jobDescription, resumeText) {
  return `请对照岗位描述和简历原文，输出严格 JSON。

要求：
1. 将 JD 拆成两类完整条目：职位描述/工作内容、职位要求。requirements 的 type 只能是 "work_content" 或 "job_requirement"。
2. 工作内容也必须匹配，例如“协助市场传播、线下活动执行、新媒体运营”等；不要只匹配职位要求。
3. requirements 的 details 必须保留原编号和完整含义，不要过度摘要。title 需带编号，例如“工作内容 1”或“职位要求 3”。
2. matches 中的 resumeSnippet 必须逐字来自简历原文，尽量短但足以定位。
4. 同一条 JD 描述最多匹配 3 条最相关的简历证据；如果超过 3 条，只保留最相关的 3 条。
5. level 只能是 "strong" 或 "weak"：强匹配表示直接做过/直接满足，弱匹配表示相关但不完全直接。
6. reason 用中文，简短说明为什么匹配。
7. rewriteAdvice 不要完整重写简历，只输出改写建议：哪些匹配内容应强化、哪些不匹配内容应压缩。

JSON 结构：
{
  "jobTitle": "",
  "requirements": [{"id":"W1","type":"work_content|job_requirement","title":"工作内容 1","details":"1、完整原文...","priority":"must|nice"}],
  "matches": [{"requirementId":"R1","resumeSnippet":"","level":"strong|weak","reason":""}],
  "rewriteAdvice": {
    "strengthen": [{"source":"","why":"","suggestion":"","exampleRewrite":""}],
    "condense": [{"source":"","why":"","suggestion":""}]
  }
}

岗位描述：
${jobDescription}

简历原文：
${resumeText.slice(0, 45000)}`;
}

function parseModelJson(content) {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    return normalizeReport(parsed);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return normalizeReport(JSON.parse(cleaned.slice(start, end + 1)));
    }
    throw new Error("模型没有返回可解析的 JSON。");
  }
}

function normalizeReport(report) {
  return {
    jobTitle: stringValue(report.jobTitle),
    requirements: Array.isArray(report.requirements) ? report.requirements : [],
    matches: Array.isArray(report.matches) ? report.matches : [],
    rewriteAdvice: report.rewriteAdvice && typeof report.rewriteAdvice === "object"
      ? report.rewriteAdvice
      : report.optimizedResume?.rewriteAdvice && typeof report.optimizedResume.rewriteAdvice === "object"
        ? report.optimizedResume.rewriteAdvice
        : {},
    optimizedResume: report.optimizedResume && typeof report.optimizedResume === "object"
      ? report.optimizedResume
      : {},
  };
}

function sanitizeMatches(matches) {
  const counts = new Map();
  return matches
    .map((match, index) => ({
      requirementId: stringValue(match.requirementId || `R${index + 1}`),
      resumeSnippet: stringValue(match.resumeSnippet).slice(0, 500),
      level: match.level === "weak" ? "weak" : "strong",
      reason: stringValue(match.reason || "与岗位要求存在对应关系。").slice(0, 280),
    }))
    .filter((match) => normalizeSearchText(match.resumeSnippet).length >= 2)
    .filter((match) => {
      const count = counts.get(match.requirementId) || 0;
      if (count >= 3) return false;
      counts.set(match.requirementId, count + 1);
      return true;
    })
    .slice(0, 80);
}

function buildLocalDemoReport(jobDescription, resumeText) {
  const demoRequirements = splitJobDescription(jobDescription).slice(0, 16);
  const requirementKeywords = demoRequirements.map((requirement) =>
    extractKeywords(requirement.fullText).slice(0, 10),
  );
  const lines = resumeText
    .split(/\n|。|；|;|\./)
    .map((line) => line.trim())
    .filter((line) => line.length >= 6);
  const matches = [];

  for (const line of lines) {
    const normalizedLine = normalizeSearchText(line);
    const scored = requirementKeywords
      .map((reqKeywords, index) => ({
        index,
        hitKeywords: reqKeywords.filter((keyword) =>
          normalizedLine.includes(normalizeSearchText(keyword)),
        ),
      }))
      .sort((a, b) => b.hitKeywords.length - a.hitKeywords.length);
    const best = scored[0];
    if (best?.hitKeywords.length > 0) {
      matches.push({
        requirementId: demoRequirements[best.index].id,
        resumeSnippet: line.slice(0, 180),
        level: best.hitKeywords.length >= 2 ? "strong" : "weak",
        reason: `命中岗位关键词：${best.hitKeywords.slice(0, 4).join("、")}`,
      });
    }
    if (matches.length >= 12) break;
  }

  const unmatchedLines = lines
    .filter((line) => !matches.some((match) => normalizeSearchText(match.resumeSnippet) === normalizeSearchText(line.slice(0, 180))))
    .slice(0, 5);
  return {
    jobTitle: "",
    requirements: demoRequirements.map((requirement, index) => ({
      id: requirement.id,
      type: requirement.type,
      title: requirement.title,
      details: requirement.fullText,
      priority: "must",
    })),
    matches,
    rewriteAdvice: {
      strengthen: matches.slice(0, 8).map((match) => ({
        source: match.resumeSnippet,
        why: match.reason,
        suggestion: "把这段经历前置或加粗相关关键词；如果原简历已有数字、规模、结果，把结果放到句首。",
        exampleRewrite: `${match.resumeSnippet}（建议补足：动作 + 工具/方法 + 量化结果 + 与岗位关键词的对应关系）`,
      })),
      condense: unmatchedLines.map((line) => ({
        source: line,
        why: "暂未直接命中岗位关键词，可降低篇幅占比。",
        suggestion: "压缩为一句背景信息，给匹配度更高的经历让位。",
      })),
    },
  };
}

function extractKeywords(text) {
  const tokens = text.match(/[A-Za-z][A-Za-z0-9+#.]{1,}|[\u4e00-\u9fa5]{2,8}/g) || [];
  const stop = new Set([
    "岗位职责",
    "任职要求",
    "优先",
    "负责",
    "熟悉",
    "能力",
    "相关",
    "以上",
    "以及",
    "进行",
    "工作",
  ]);
  const counts = new Map();
  for (const token of tokens) {
    const value = token.trim();
    if (value.length < 2 || stop.has(value)) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([token]) => token);
}

async function createMatchMapPdf(pdfBuffer, pages, report, resumeText, jobDescription) {
  const sourceDoc = await PDFDocument.load(pdfBuffer);
  const outDoc = await PDFDocument.create();
  const requirements = normalizeRequirements(report, jobDescription);
  const matchedRequirementIds = new Set(
    report.matches.map((match) => stringValue(match.requirementId)).filter(Boolean),
  );
  const requirementLayout = buildRequirementCards(
    requirements,
    matchedRequirementIds,
    MAP_PANEL_WIDTH,
  );
  const locations = report.matches.map((match, index) => ({
    match,
    index,
    location: locateSnippet(pages, match.resumeSnippet),
  })).sort(compareLocatedMatches);

  for (let pageIndex = 0; pageIndex < sourceDoc.getPageCount(); pageIndex += 1) {
    const sourcePage = sourceDoc.getPage(pageIndex);
    const { width, height } = sourcePage.getSize();
    const pageHeight = Math.max(height, requirementLayout.totalHeight);
    const yOffset = pageHeight - height;
    const [embeddedPage] = await outDoc.embedPages([sourcePage]);
    const panelX = width + MAP_GAP_WIDTH;
    const outPage = outDoc.addPage([width + MAP_GAP_WIDTH + MAP_PANEL_WIDTH, pageHeight]);

    outPage.drawRectangle({
      x: 0,
      y: 0,
      width: width + MAP_GAP_WIDTH + MAP_PANEL_WIDTH,
      height: pageHeight,
      color: rgb(0.985, 0.98, 0.955),
    });
    outPage.drawRectangle({
      x: width,
      y: 0,
      width: MAP_GAP_WIDTH,
      height: pageHeight,
      color: rgb(1, 0.995, 0.975),
    });
    outPage.drawPage(embeddedPage, { x: 0, y: yOffset, width, height });

    const panelPng = await renderRequirementPanel({
      width: MAP_PANEL_WIDTH,
      height: pageHeight,
      pageIndex,
      totalPages: sourceDoc.getPageCount(),
      cards: requirementLayout.cards,
    });
    const panelImage = await outDoc.embedPng(panelPng);
    outPage.drawImage(panelImage, {
      x: panelX,
      y: 0,
      width: MAP_PANEL_WIDTH,
      height: pageHeight,
    });

    const pageLocations = locations.filter(
      (entry) => entry.location?.pageIndex === pageIndex,
    );
    for (const entry of pageLocations) {
      const card = requirementLayout.cardById.get(entry.match.requirementId);
      if (!card) continue;

      const isWeak = entry.match.level === "weak";
      const lineColor = isWeak ? rgb(0.86, 0.68, 0.18) : rgb(0.86, 0.48, 0.02);
      const fillColor = isWeak ? rgb(1, 0.93, 0.5) : rgb(1, 0.72, 0.08);
      const cardY = pageHeight - (card.top + card.height / 2);
      const cardX = panelX + 18;

      for (const rect of entry.location.rects) {
        const box = {
          x: clamp(rect.x - 2, 0, width),
          y: clamp(rect.y + yOffset - 3, 0, pageHeight),
          width: clamp(rect.width + 4, 2, width),
          height: clamp(rect.height + 6, 8, pageHeight),
        };
        outPage.drawRectangle({
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          color: fillColor,
          opacity: isWeak ? 0.14 : 0.2,
          borderColor: lineColor,
          borderWidth: isWeak ? 0.8 : 1.2,
        });
        drawStraightConnector(outPage, {
          start: {
            x: Math.min(box.x + box.width + 5, width - 2),
            y: box.y + box.height / 2,
          },
          end: { x: cardX, y: cardY },
          color: lineColor,
          thickness: isWeak ? 0.8 : 1.4,
          opacity: isWeak ? 0.58 : 0.78,
          dashArray: isWeak ? [5, 4] : undefined,
        });
      }
    }
  }

  await appendRewriteAdvicePages(outDoc, report, resumeText, jobDescription);
  return Buffer.from(await outDoc.save());
}

function drawStraightConnector(page, { start, end, color, thickness, opacity, dashArray }) {
  const background = rgb(1, 0.995, 0.975);
  const underlayThickness = thickness + 3.2;
  page.drawLine({
    start,
    end,
    thickness: underlayThickness,
    color: background,
    opacity: 0.92,
  });
  page.drawLine({
    start,
    end,
    thickness,
    color,
    opacity,
    dashArray,
  });
}

function normalizeRequirements(report, jobDescription) {
  const fromReport = asArray(report.requirements)
    .map((requirement, index) => {
      const id = stringValue(requirement.id || requirement.requirementId || `R${index + 1}`);
      const type = normalizeRequirementType(requirement.type);
      const title = stringValue(requirement.title || requirement.name);
      const details = stringValue(requirement.details || requirement.text || requirement.description || requirement);
      const fullText = details || title;
      return {
        id,
        type,
        title: title || defaultRequirementTitle(type, index + 1),
        fullText: fullText || title || `岗位要求 ${index + 1}`,
        priority: stringValue(requirement.priority),
      };
    })
    .filter((requirement) => requirement.fullText);

  if (fromReport.length) return fromReport;

  return splitJobDescription(jobDescription);
}

function splitJobDescription(jobDescription) {
  const text = stringValue(jobDescription);
  const workSection = extractSection(text, ["职位描述", "工作内容", "岗位职责"], ["职位要求", "任职要求"]);
  const requirementSection = extractSection(text, ["职位要求", "任职要求"], []);
  const workItems = splitNumberedItems(workSection || text)
    .filter((item) => isLikelyWorkContent(item.text))
    .map((item, index) => ({
      id: `W${index + 1}`,
      type: "work_content",
      title: `工作内容 ${item.number || index + 1}`,
      fullText: item.number ? `${item.number}、${item.text}` : item.text,
      priority: "must",
    }));
  const requirementItems = splitNumberedItems(requirementSection)
    .map((item, index) => ({
      id: `R${index + 1}`,
      type: "job_requirement",
      title: `职位要求 ${item.number || index + 1}`,
      fullText: item.number ? `${item.number}、${item.text}` : item.text,
      priority: "must",
    }));
  const combined = [...workItems, ...requirementItems];
  if (combined.length) return combined.slice(0, 24);

  const fallback = text
    .split(/\n|。|；|;|(?=\d+[.、])|(?=[-•*]\s*)/)
    .map((line) => line.replace(/^[-•*\d.、\s]+/, "").trim())
    .filter((line) => line.length >= 6)
    .slice(0, 18);
  return fallback.map((line, index) => ({
    id: `R${index + 1}`,
    type: "job_requirement",
    title: `岗位描述 ${index + 1}`,
    fullText: line,
    priority: "",
  }));
}

function extractSection(text, startMarkers, endMarkers) {
  const normalized = stringValue(text);
  let start = -1;
  let markerLength = 0;
  for (const marker of startMarkers) {
    const index = normalized.indexOf(marker);
    if (index >= 0 && (start < 0 || index < start)) {
      start = index;
      markerLength = marker.length;
    }
  }
  if (start < 0) return "";
  let end = normalized.length;
  for (const marker of endMarkers) {
    const index = normalized.indexOf(marker, start + markerLength);
    if (index >= 0 && index < end) end = index;
  }
  return normalized.slice(start + markerLength, end).trim();
}

function splitNumberedItems(text) {
  const value = stringValue(text)
    .replace(/\r/g, "\n")
    .replace(/([；;。])\s*(?=\d+[、.．])/g, "$1\n")
    .replace(/\s+(?=\d+[、.．])/g, "\n");
  const matches = [...value.matchAll(/(?:^|\n)\s*(\d+)[、.．]\s*([\s\S]*?)(?=(?:\n\s*\d+[、.．])|$)/g)];
  if (matches.length) {
    return matches
      .map((match) => ({
        number: match[1],
        text: match[2].replace(/\s+/g, " ").trim(),
      }))
      .filter((item) => item.text.length >= 4);
  }
  return value
    .split(/\n|。|；|;/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 6)
    .map((text, index) => ({ number: String(index + 1), text }));
}

function isLikelyWorkContent(text) {
  const value = stringValue(text);
  if (!value) return false;
  if (/本科|学历|专业|能力|经验优先|沟通|执行力|责任感|审美|文案|网感|熟悉|具备/.test(value)) {
    return false;
  }
  return /协助|负责|完成|执行|策划|运营|整理|对接|落地|筹备|传播|活动|新媒体|项目组/.test(value);
}

function normalizeRequirementType(type) {
  const value = stringValue(type);
  if (value === "work_content" || /工作|职责|描述|content|duty/i.test(value)) {
    return "work_content";
  }
  return "job_requirement";
}

function defaultRequirementTitle(type, index) {
  return type === "work_content" ? `工作内容 ${index}` : `职位要求 ${index}`;
}

function buildRequirementCards(requirements, matchedRequirementIds, panelWidth) {
  const cards = [];
  const cardById = new Map();
  let top = 58;
  for (const requirement of requirements) {
    const lines = wrapText(requirement.fullText, 35);
    const height = Math.max(68, 46 + lines.length * 13);
    const card = {
      ...requirement,
      lines,
      top,
      height,
      matched: matchedRequirementIds.has(requirement.id),
      x: 16,
      width: panelWidth - 32,
    };
    cards.push(card);
    if (!cardById.has(requirement.id)) cardById.set(requirement.id, card);
    top += height + 10;
  }
  return {
    cards,
    cardById,
    totalHeight: Math.max(842, top + 28),
  };
}

async function renderRequirementPanel({ width, height, pageIndex, totalPages, cards }) {
  const scale = 2;
  const rows = [
    `<rect width="${width}" height="${height}" fill="#fbf7e8"/>`,
    `<text x="18" y="28" class="title">JD内容匹配图</text>`,
    `<text x="18" y="44" class="meta">简历第 ${pageIndex + 1} / ${totalPages} 页 · 灰色为未匹配内容</text>`,
  ];

  for (const card of cards) {
    const fill = card.matched ? "#fffdf7" : "#eeeeea";
    const stroke = card.matched
      ? card.type === "work_content" ? "#c97e1d" : "#d9a632"
      : "#c7c4bd";
    const label = card.matched ? "已匹配" : "未匹配/待补证据";
    const typeLabel = card.type === "work_content" ? "工作内容" : "职位要求";
    const labelFill = card.matched ? (card.type === "work_content" ? "#b35f00" : "#d89100") : "#8b8982";
    rows.push(`<rect x="${card.x}" y="${card.top}" width="${card.width}" height="${card.height}" rx="7" fill="${fill}" stroke="${stroke}" stroke-width="1"/>`);
    rows.push(`<text x="${card.x + 12}" y="${card.top + 18}" class="cardTitle">${escapeXml(card.title)}</text>`);
    rows.push(`<text x="${card.x + 12}" y="${card.top + 34}" class="${card.matched ? "body" : "muted"}">${escapeXml(typeLabel)} · ${escapeXml(label)}</text>`);
    let y = card.top + 52;
    for (const line of card.lines) {
      rows.push(`<text x="${card.x + 12}" y="${y}" class="${card.matched ? "body" : "muted"}">${escapeXml(line)}</text>`);
      y += 13;
    }
    rows.push(`<circle cx="${card.x}" cy="${card.top + card.height / 2}" r="3.2" fill="${labelFill}"/>`);
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}">
    <style>
      text { font-family: "PingFang SC", "Hiragino Sans GB", "STHeiti", sans-serif; }
      .title { font-size: 15px; font-weight: 700; fill: #43350d; }
      .meta { font-size: 8.5px; fill: #8a7540; }
      .cardTitle { font-size: 10px; font-weight: 700; fill: #2f2c25; }
      .body { font-size: 8.7px; fill: #3e382e; }
      .muted { font-size: 8.7px; fill: #8a887f; }
    </style>
    ${rows.join("\n")}
  </svg>`;

  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function appendRewriteAdvicePages(outDoc, report, resumeText, jobDescription) {
  const rows = buildRewriteAdviceRows(report, resumeText, jobDescription);
  const pages = paginateRows(rows, 48);
  for (let index = 0; index < pages.length; index += 1) {
    const page = outDoc.addPage([595, 842]);
    const png = await renderAdvicePage({
      rows: pages[index],
      pageIndex: index,
      totalPages: pages.length,
      width: 595,
      height: 842,
    });
    const image = await outDoc.embedPng(png);
    page.drawImage(image, { x: 0, y: 0, width: 595, height: 842 });
  }
}

function buildRewriteAdviceRows(report, resumeText, jobDescription) {
  const advice = normalizeRewriteAdvice(report, resumeText);
  const summary = buildRequirementSummary(report);
  const rows = [
    { text: "岗位匹配改写建议", style: "title" },
    { text: `已满足：${summary.satisfied.length ? summary.satisfied.join("；") : "暂无明确满足项"}`, style: "body" },
    { text: `未满足/待补证据：${summary.unmet.length ? summary.unmet.join("；") : "岗位要求均有对应证据或未识别到缺口"}`, style: "body" },
    { text: "匹配度高的内容：强化改写", style: "heading" },
  ];

  for (const item of advice.strengthen) {
    pushWrappedRows(rows, `原文片段：${item.source}`, "quote", 52);
    if (item.why) pushWrappedRows(rows, `匹配原因：${item.why}`, "body", 52);
    if (item.suggestion) pushWrappedRows(rows, `处理建议：${item.suggestion}`, "body", 52);
    if (item.exampleRewrite) pushWrappedRows(rows, `强化示例：${item.exampleRewrite}`, "body", 52);
    rows.push({ text: "", style: "space" });
  }

  rows.push({ text: "匹配度低的内容：缩写或降权", style: "heading" });
  for (const item of advice.condense) {
    pushWrappedRows(rows, `原文片段：${item.source}`, "quote", 52);
    if (item.why) pushWrappedRows(rows, `原因：${item.why}`, "body", 52);
    if (item.suggestion) pushWrappedRows(rows, `处理建议：${item.suggestion}`, "body", 52);
    rows.push({ text: "", style: "space" });
  }

  if (!advice.strengthen.length && !advice.condense.length) {
    rows.push({ text: "暂无可生成的改写建议。", style: "body" });
  }

  return rows;
}

function pushWrappedRows(rows, text, style, maxChars) {
  for (const line of wrapText(text, maxChars)) {
    rows.push({ text: line, style });
  }
}

function paginateRows(rows, maxRows) {
  const pages = [];
  let current = [];
  for (const row of rows) {
    if (current.length >= maxRows && row.style !== "space") {
      pages.push(current);
      current = [];
    }
    current.push(row);
  }
  if (current.length) pages.push(current);
  return pages.length ? pages : [[{ text: "暂无改写建议。", style: "body" }]];
}

async function renderAdvicePage({ rows, pageIndex, totalPages, width, height }) {
  const scale = 2;
  const elements = [
    `<rect width="${width}" height="${height}" fill="#fffdf8"/>`,
    `<text x="48" y="38" class="meta">改写建议 ${pageIndex + 1} / ${totalPages}</text>`,
  ];
  let y = 76;
  for (const row of rows) {
    if (row.style === "space") {
      y += 9;
      continue;
    }
    elements.push(`<text x="48" y="${y}" class="${row.style}">${escapeXml(row.text)}</text>`);
    y += row.style === "title" ? 28 : row.style === "heading" ? 22 : 16;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}">
    <style>
      text { font-family: "PingFang SC", "Hiragino Sans GB", "STHeiti", sans-serif; }
      .title { font-size: 20px; font-weight: 800; fill: #25231f; }
      .heading { font-size: 13px; font-weight: 800; fill: #177d72; }
      .body { font-size: 10.5px; fill: #2f2c25; }
      .quote { font-size: 9.5px; fill: #6b6251; }
      .meta { font-size: 9px; fill: #8a7540; }
    </style>
    ${elements.join("\n")}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function createHighlightedPdf(pdfBuffer, pages, report) {
  const sourceDoc = await PDFDocument.load(pdfBuffer);
  const outDoc = await PDFDocument.create();
  const locations = report.matches.map((match, index) => ({
    match,
    index,
    location: locateSnippet(pages, match.resumeSnippet),
  })).sort(compareLocatedMatches);
  const summary = buildRequirementSummary(report);

  for (let pageIndex = 0; pageIndex < sourceDoc.getPageCount(); pageIndex += 1) {
    const sourcePage = sourceDoc.getPage(pageIndex);
    const { width, height } = sourcePage.getSize();
    const [embeddedPage] = await outDoc.embedPages([sourcePage]);
    const outPage = outDoc.addPage([width + NOTE_WIDTH, height]);

    outPage.drawPage(embeddedPage, { x: 0, y: 0, width, height });
    outPage.drawRectangle({
      x: width,
      y: 0,
      width: NOTE_WIDTH,
      height,
      color: rgb(0.985, 0.975, 0.925),
    });
    outPage.drawLine({
      start: { x: width, y: 0 },
      end: { x: width, y: height },
      thickness: 0.8,
      color: rgb(0.78, 0.68, 0.42),
    });

    const pageLocations = locations.filter(
      (entry) => entry.location?.pageIndex === pageIndex,
    );
    for (const entry of pageLocations) {
      const color = entry.match.level === "weak" ? rgb(1, 0.9, 0.42) : rgb(1, 0.74, 0.06);
      for (const rect of entry.location.rects) {
        outPage.drawRectangle({
          x: clamp(rect.x - 1, 0, width),
          y: clamp(rect.y - 2, 0, height),
          width: clamp(rect.width + 2, 2, width),
          height: clamp(rect.height + 4, 8, height),
          color,
          opacity: entry.match.level === "weak" ? 0.28 : 0.42,
        });
      }
    }

    const unresolved = pageIndex === 0
      ? locations.filter((entry) => !entry.location).slice(0, 4)
      : [];
    const panelPng = await renderNotesPanel({
      width: NOTE_WIDTH,
      height,
      pageIndex,
      totalPages: sourceDoc.getPageCount(),
      summary: pageIndex === sourceDoc.getPageCount() - 1 ? summary : null,
      notes: [...pageLocations, ...unresolved].map((entry) => ({
        level: entry.match.level,
        reason: entry.location ? entry.match.reason : `未能定位原文：${entry.match.reason}`,
        snippet: entry.match.resumeSnippet,
      })),
    });
    const panelImage = await outDoc.embedPng(panelPng);
    outPage.drawImage(panelImage, {
      x: width,
      y: 0,
      width: NOTE_WIDTH,
      height,
    });
  }

  return Buffer.from(await outDoc.save());
}

function locateSnippet(pages, snippet) {
  const needle = normalizeSearchText(snippet);
  if (!needle) return null;

  for (const page of pages) {
    const map = buildNormalizedPageMap(page);
    let start = map.text.indexOf(needle);
    if (start < 0 && needle.length > 16) {
      start = map.text.indexOf(needle.slice(0, Math.max(12, Math.floor(needle.length * 0.7))));
    }
    if (start >= 0) {
      const end = start + Math.min(needle.length, map.text.length - start);
      const itemIndexes = new Set(
        map.positions
          .slice(start, end)
          .map((entry) => entry.itemIndex)
          .filter((index) => index !== undefined),
      );
      const rects = rectsForItems(page, itemIndexes);
      if (rects.length) {
        return { pageIndex: page.pageIndex, rects };
      }
    }
  }

  const terms = extractKeywords(snippet).slice(0, 5).map(normalizeSearchText);
  for (const page of pages) {
    const itemIndexes = new Set();
    for (const item of page.items) {
      const itemText = normalizeSearchText(item.str);
      if (terms.some((term) => term.length >= 2 && itemText.includes(term))) {
        itemIndexes.add(item.index);
      }
    }
    const rects = rectsForItems(page, itemIndexes);
    if (rects.length) {
      return { pageIndex: page.pageIndex, rects };
    }
  }

  return null;
}

function buildNormalizedPageMap(page) {
  let text = "";
  const positions = [];
  for (const item of page.items) {
    for (const char of item.str) {
      const normalized = normalizeSearchText(char);
      if (!normalized) continue;
      text += normalized;
      positions.push({ itemIndex: item.index });
    }
  }
  return { text, positions };
}

function rectsForItems(page, itemIndexes) {
  const selected = page.items.filter((item) => itemIndexes.has(item.index));
  const lines = new Map();
  for (const item of selected) {
    const key = Math.round(item.y / 4) * 4;
    const current = lines.get(key) || {
      x1: item.x,
      y1: item.y,
      x2: item.x + item.width,
      y2: item.y + item.height,
    };
    current.x1 = Math.min(current.x1, item.x);
    current.y1 = Math.min(current.y1, item.y);
    current.x2 = Math.max(current.x2, item.x + item.width);
    current.y2 = Math.max(current.y2, item.y + item.height);
    lines.set(key, current);
  }
  return [...lines.values()]
    .map((line) => ({
      x: line.x1,
      y: line.y1 - 1,
      width: Math.max(2, line.x2 - line.x1),
      height: Math.max(8, line.y2 - line.y1 + 2),
    }))
    .slice(0, 8);
}

function compareLocatedMatches(a, b) {
  if (!a.location && !b.location) return a.index - b.index;
  if (!a.location) return 1;
  if (!b.location) return -1;
  if (a.location.pageIndex !== b.location.pageIndex) {
    return a.location.pageIndex - b.location.pageIndex;
  }
  const aRect = a.location.rects[0] || { y: 0, x: 0 };
  const bRect = b.location.rects[0] || { y: 0, x: 0 };
  if (Math.abs(aRect.y - bRect.y) > 4) return bRect.y - aRect.y;
  return aRect.x - bRect.x;
}

function buildRequirementSummary(report) {
  const requirements = asArray(report.requirements)
    .map((requirement, index) => ({
      id: stringValue(requirement.id || requirement.requirementId || `R${index + 1}`),
      title: stringValue(requirement.title || requirement.name || requirement.details || requirement),
    }))
    .filter((requirement) => requirement.title);
  const matchedIds = new Set(
    report.matches.map((match) => stringValue(match.requirementId)).filter(Boolean),
  );
  const satisfied = requirements
    .filter((requirement) => matchedIds.has(requirement.id))
    .map((requirement) => requirement.title);
  const unmet = requirements
    .filter((requirement) => !matchedIds.has(requirement.id))
    .map((requirement) => requirement.title);

  return {
    satisfied: satisfied.length
      ? satisfied
      : report.matches.map((match) => match.reason).filter(Boolean).slice(0, 6),
    unmet,
  };
}

function buildMatchSummary(report, jobDescription) {
  const requirements = normalizeRequirements(report, jobDescription);
  const evidenceCounts = new Map();
  for (const match of report.matches || []) {
    const id = stringValue(match.requirementId);
    if (!id) continue;
    evidenceCounts.set(id, (evidenceCounts.get(id) || 0) + 1);
  }

  const matched = [];
  const unmatched = [];
  for (const requirement of requirements) {
    const count = evidenceCounts.get(requirement.id) || 0;
    const item = {
      id: requirement.id,
      type: requirement.type,
      title: requirement.title,
      fullText: requirement.fullText,
      evidenceCount: count,
    };
    if (count > 0) matched.push(item);
    else unmatched.push(item);
  }
  return { matched, unmatched };
}

async function renderNotesPanel({ width, height, pageIndex, totalPages, notes, summary }) {
  const scale = 2;
  const rows = [];
  let y = 48;
  const noteBottom = summary ? height - 170 : height - 46;
  rows.push(
    `<text x="18" y="28" class="title">匹配批注</text>`,
    `<text x="18" y="43" class="meta">第 ${pageIndex + 1} / ${totalPages} 页</text>`,
  );

  if (!notes.length) {
    rows.push(`<text x="18" y="${y}" class="empty">本页暂无定位匹配</text>`);
  }

  for (const note of notes.slice(0, 7)) {
    const badge = note.level === "weak" ? "弱匹配" : "强匹配";
    const color = note.level === "weak" ? "#e3b83b" : "#d89100";
    rows.push(`<rect x="16" y="${y - 2}" width="52" height="18" rx="5" fill="${color}"/>`);
    rows.push(`<text x="25" y="${y + 11}" class="badge">${escapeXml(badge)}</text>`);
    y += 30;
    for (const line of wrapText(note.reason, 14).slice(0, 4)) {
      rows.push(`<text x="18" y="${y}" class="body">${escapeXml(line)}</text>`);
      y += 16;
    }
    const snippet = `原文：${note.snippet}`;
    for (const line of wrapText(snippet, 16).slice(0, 3)) {
      rows.push(`<text x="18" y="${y}" class="quote">${escapeXml(line)}</text>`);
      y += 14;
    }
    y += 14;
    if (y > noteBottom) {
      rows.push(`<text x="18" y="${noteBottom + 18}" class="meta">更多匹配见报告 JSON</text>`);
      break;
    }
  }

  if (summary) {
    let summaryY = Math.max(y + 4, height - 152);
    rows.push(`<line x1="16" y1="${summaryY}" x2="${width - 16}" y2="${summaryY}" stroke="#d2bd78" stroke-width="0.8"/>`);
    summaryY += 19;
    rows.push(`<text x="18" y="${summaryY}" class="subtitle">匹配总结</text>`);
    summaryY += 18;
    rows.push(`<text x="18" y="${summaryY}" class="summaryLabel ok">已满足</text>`);
    summaryY += 14;
    const satisfiedText = summary.satisfied.length ? summary.satisfied.join("；") : "暂无明确满足项";
    for (const line of wrapText(satisfiedText, 17).slice(0, 4)) {
      rows.push(`<text x="18" y="${summaryY}" class="summary">${escapeXml(line)}</text>`);
      summaryY += 13;
    }
    summaryY += 5;
    rows.push(`<text x="18" y="${summaryY}" class="summaryLabel miss">未满足/待补证据</text>`);
    summaryY += 14;
    const unmetText = summary.unmet.length ? summary.unmet.join("；") : "岗位要求均有对应证据或未识别到缺口";
    for (const line of wrapText(unmetText, 17).slice(0, 4)) {
      rows.push(`<text x="18" y="${summaryY}" class="summary">${escapeXml(line)}</text>`);
      summaryY += 13;
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}">
    <style>
      text { font-family: "PingFang SC", "Hiragino Sans GB", "STHeiti", sans-serif; }
      .title { font-size: 15px; font-weight: 700; fill: #43350d; }
      .subtitle { font-size: 12px; font-weight: 700; fill: #43350d; }
      .meta { font-size: 8px; fill: #8a7540; }
      .badge { font-size: 8px; font-weight: 700; fill: white; }
      .body { font-size: 9.5px; fill: #2f2c25; }
      .quote { font-size: 8px; fill: #6b6251; }
      .empty { font-size: 10px; fill: #8a7540; }
      .summaryLabel { font-size: 8.5px; font-weight: 700; }
      .summaryLabel.ok { fill: #177d72; }
      .summaryLabel.miss { fill: #a34b00; }
      .summary { font-size: 8px; fill: #4e4637; }
    </style>
    <rect width="${width}" height="${height}" fill="#fbf7e8"/>
    ${rows.join("\n")}
  </svg>`;

  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function createOptimizedDocx(report, resumeText, jobDescription) {
  const advice = normalizeRewriteAdvice(report, resumeText);
  const summary = buildRequirementSummary(report);
  const children = [];

  children.push(
    new Paragraph({
      text: "岗位匹配改写建议",
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.CENTER,
    }),
  );

  if (report.jobTitle) {
    children.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [
          new TextRun({
            text: `目标岗位：${report.jobTitle}`,
            bold: true,
          }),
        ],
      }),
    );
  }

  addSection(children, "岗位要求覆盖", [
    `已满足：${summary.satisfied.length ? summary.satisfied.join("；") : "暂无明确满足项"}`,
    `未满足/待补证据：${summary.unmet.length ? summary.unmet.join("；") : "岗位要求均有对应证据或未识别到缺口"}`,
  ]);
  addAdviceSection(children, "匹配度高的内容：强化改写", advice.strengthen, true);
  addAdviceSection(children, "匹配度低的内容：缩写或降权", advice.condense, false);

  children.push(
    new Paragraph({
      children: [
        new TextRun({
          text: "说明：本文件只提供局部强化和缩写建议，不重新完整改写简历；所有改写都应以原简历事实为边界。",
          italics: true,
          color: "666666",
          size: 18,
        }),
      ],
      spacing: { before: 320 },
    }),
  );

  const doc = new Document({
    creator: "Resume Job Matcher",
    description: "岗位匹配改写建议",
    sections: [
      {
        properties: {
          page: {
            margin: { top: 900, right: 900, bottom: 900, left: 900 },
          },
        },
        children,
      },
    ],
  });

  return Packer.toBuffer(doc);
}

function normalizeRewriteAdvice(report, resumeText) {
  const raw = report.rewriteAdvice || report.optimizedResume?.rewriteAdvice || report.optimizedResume || {};
  const strengthen = asArray(raw.strengthen)
    .map((item) => normalizeAdviceItem(item, true))
    .filter((item) => item.source || item.suggestion);
  const condense = asArray(raw.condense)
    .map((item) => normalizeAdviceItem(item, false))
    .filter((item) => item.source || item.suggestion);

  if (!strengthen.length) {
    strengthen.push(
      ...report.matches.slice(0, 10).map((match) => ({
        source: match.resumeSnippet,
        why: match.reason,
        suggestion: match.level === "strong"
          ? "保留并前置这段内容，强化与岗位关键词直接相关的动作、工具和结果。"
          : "保留这段相关经历，但补足与岗位要求之间的连接词，避免看起来只是泛相关。",
        exampleRewrite: `${match.resumeSnippet}（建议改写方向：补充动作 + 方法/工具 + 可验证结果，并把岗位关键词放在句首或句尾。）`,
      })),
    );
  }

  if (!condense.length) {
    const matchedText = new Set(report.matches.map((match) => normalizeSearchText(match.resumeSnippet)));
    const lines = resumeText
      .split(/\n|。|；|;|\./)
      .map((line) => line.trim())
      .filter((line) => line.length >= 8)
      .filter((line) => !matchedText.has(normalizeSearchText(line.slice(0, 500))))
      .slice(0, 6);
    condense.push(
      ...lines.map((line) => ({
        source: line,
        why: "这段内容暂未被识别为目标岗位的直接证据。",
        suggestion: "压缩为一句背景信息，减少篇幅，把空间留给已命中的经历、技能或成果。",
      })),
    );
  }

  return { strengthen, condense };
}

function normalizeAdviceItem(item, isStrengthen) {
  if (typeof item === "string") {
    return {
      source: item,
      why: "",
      suggestion: isStrengthen ? "强化与岗位关键词相关的动作和结果。" : "压缩表达，降低篇幅占比。",
      exampleRewrite: "",
    };
  }
  return {
    source: stringValue(item.source || item.resumeSnippet || item.original),
    why: stringValue(item.why || item.reason),
    suggestion: stringValue(item.suggestion || item.action),
    exampleRewrite: stringValue(item.exampleRewrite || item.rewrite || item.rewritten),
  };
}

function addAdviceSection(children, title, items, includeRewrite) {
  const normalized = items.filter((item) => item.source || item.suggestion);
  if (!normalized.length) return;
  children.push(new Paragraph({ text: title, heading: HeadingLevel.HEADING_2 }));
  for (const item of normalized) {
    if (item.source) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: "原文片段：", bold: true }), new TextRun(item.source)],
          spacing: { before: 120, after: 60 },
        }),
      );
    }
    if (item.why) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: "匹配原因：", bold: true }), new TextRun(item.why)],
          bullet: { level: 0 },
          spacing: { after: 60 },
        }),
      );
    }
    if (item.suggestion) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: "处理建议：", bold: true }), new TextRun(item.suggestion)],
          bullet: { level: 0 },
          spacing: { after: 60 },
        }),
      );
    }
    if (includeRewrite && item.exampleRewrite) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: "强化示例：", bold: true }), new TextRun(item.exampleRewrite)],
          bullet: { level: 0 },
          spacing: { after: 120 },
        }),
      );
    }
  }
}

function addSection(children, title, items) {
  const normalized = items.map(stringValue).filter(Boolean);
  if (!normalized.length) return;
  children.push(new Paragraph({ text: title, heading: HeadingLevel.HEADING_2 }));
  for (const item of normalized) {
    children.push(
      new Paragraph({
        children: [new TextRun(item)],
        bullet: { level: 0 },
        spacing: { after: 80 },
      }),
    );
  }
}

function addGroupedSection(children, title, groups) {
  const normalized = groups.filter(Boolean);
  if (!normalized.length) return;
  children.push(new Paragraph({ text: title, heading: HeadingLevel.HEADING_2 }));
  for (const group of normalized) {
    if (typeof group === "string") {
      children.push(new Paragraph({ children: [new TextRun(group)] }));
      continue;
    }
    const heading = stringValue(group.heading || group.title);
    if (heading) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: heading, bold: true })],
          spacing: { before: 120, after: 80 },
        }),
      );
    }
    for (const bullet of asArray(group.bullets).map(stringValue).filter(Boolean)) {
      children.push(
        new Paragraph({
          children: [new TextRun(bullet)],
          bullet: { level: 0 },
          spacing: { after: 80 },
        }),
      );
    }
  }
}

function parseMultipart(buffer, boundary) {
  const boundaryBuffer = Buffer.from(`--${boundary}`);
  const rawParts = splitBuffer(buffer, boundaryBuffer);
  const parts = [];

  for (const rawPart of rawParts) {
    let part = rawPart;
    if (!part.length || part.equals(Buffer.from("--\r\n")) || part.equals(Buffer.from("--"))) {
      continue;
    }
    if (part.slice(0, 2).toString() === "\r\n") part = part.slice(2);
    if (part.slice(-2).toString() === "\r\n") part = part.slice(0, -2);
    if (part.slice(-2).toString() === "--") part = part.slice(0, -2);

    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd < 0) continue;

    const headerText = part.slice(0, headerEnd).toString("utf8");
    const data = part.slice(headerEnd + 4);
    const disposition = headerText.match(/content-disposition:\s*([^\r\n]+)/i)?.[1] || "";
    const name = disposition.match(/name="([^"]+)"/)?.[1];
    const filename = disposition.match(/filename="([^"]*)"/)?.[1];
    const contentType = headerText.match(/content-type:\s*([^\r\n]+)/i)?.[1] || "";

    if (name) parts.push({ name, filename, contentType, data });
  }

  return parts;
}

function splitBuffer(buffer, separator) {
  const parts = [];
  let start = 0;
  let index = buffer.indexOf(separator, start);
  while (index >= 0) {
    parts.push(buffer.slice(start, index));
    start = index + separator.length;
    index = buffer.indexOf(separator, start);
  }
  parts.push(buffer.slice(start));
  return parts;
}

function stringField(parts, name) {
  return (
    parts.find((part) => part.name === name)?.data?.toString("utf8") || ""
  );
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("上传文件过大，请使用 35MB 以内的 PDF。"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonPayload(req) {
  const body = await readBody(req, MAX_JSON_BYTES);
  if (!body.length) return {};
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw Object.assign(new Error("请求 JSON 格式不正确。"), { statusCode: 400 });
  }
}

async function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === "/") pathname = "/index.html";
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    return sendText(res, "Forbidden", 403);
  }

  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return sendText(res, "Not found", 404);
    res.writeHead(200, {
      "content-type": contentTypeFor(filePath),
      "cache-control": "no-store",
    });
    fs.createReadStream(filePath).pipe(res);
  } catch {
    return sendText(res, "Not found", 404);
  }
}

async function sendJobFile(res, jobId, filename) {
  const allowed = new Set([
    "job.txt",
    "original.pdf",
    "match-report.json",
    "match-map.pdf",
    "highlighted.pdf",
    "optimized.docx",
    "intro.txt",
    "meta.json",
  ]);
  if (!allowed.has(filename)) {
    return sendJson(res, { error: "不允许下载该文件。" }, 403);
  }
  const filePath = path.join(JOBS_DIR, jobId, filename);
  try {
    await fsp.access(filePath);
  } catch {
    return sendJson(res, { error: "文件不存在。" }, 404);
  }

  const downloadName = {
    "match-map.pdf": "简历-JD连线匹配图.pdf",
    "highlighted.pdf": "高亮版简历.pdf",
    "optimized.docx": "岗位匹配改写建议.docx",
    "intro.txt": "招聘者介绍语.txt",
    "match-report.json": "匹配报告.json",
    "original.pdf": "原始简历.pdf",
    "job.txt": "岗位描述.txt",
    "meta.json": "任务信息.json",
  }[filename] || filename;

  res.writeHead(200, {
    "content-type": contentTypeFor(filePath),
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
    "cache-control": "no-store",
  });
  fs.createReadStream(filePath).pipe(res);
}

async function readHistory() {
  let entries = [];
  try {
    entries = await fsp.readdir(JOBS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const metas = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      metas.push(await readJobMeta(entry.name));
    } catch {
      // Ignore incomplete directories.
    }
  }
  return metas.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function readJobMeta(jobId) {
  if (jobs.has(jobId)) return jobs.get(jobId);
  const metaPath = path.join(JOBS_DIR, jobId, "meta.json");
  const meta = JSON.parse(await fsp.readFile(metaPath, "utf8"));
  jobs.set(jobId, meta);
  return meta;
}

async function writeJobMeta(jobId, meta) {
  jobs.set(jobId, meta);
  await fsp.writeFile(
    path.join(JOBS_DIR, jobId, "meta.json"),
    JSON.stringify(meta, null, 2),
  );
}

async function patchJobMeta(jobId, patch) {
  const meta = await readJobMeta(jobId);
  const next = {
    ...meta,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  await writeJobMeta(jobId, next);
}

function createJobId() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `${stamp}-${crypto.randomBytes(4).toString("hex")}`;
}

function createCaptureId() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `capture-${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(JSON.stringify(data));
}

function sendCorsJson(res, data, status = 200) {
  return sendJson(res, data, status);
}

function sendText(res, text, status = 200) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".txt": "text/plain; charset=utf-8",
  }[ext] || "application/octet-stream";
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === "") return [];
  return [value];
}

function stringValue(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.trim();
  return String(value).trim();
}

function normalizeSearchText(text) {
  return stringValue(text)
    .toLowerCase()
    .replace(/[\s\r\n\t.,，。;；:：、/\\|()[\]{}"'“”‘’`~!！?？\-—_+=<>《》]/g, "");
}

function wrapText(text, maxChars) {
  const value = stringValue(text);
  const lines = [];
  let current = "";
  for (const char of value) {
    const charWidth = /[A-Za-z0-9]/.test(char) ? 0.55 : 1;
    const currentWidth = [...current].reduce(
      (sum, item) => sum + (/[A-Za-z0-9]/.test(item) ? 0.55 : 1),
      0,
    );
    if (current && currentWidth + charWidth > maxChars) {
      lines.push(current);
      current = char;
    } else {
      current += char;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

function escapeXml(value) {
  return stringValue(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}
