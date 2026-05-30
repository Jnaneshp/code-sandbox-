require("dotenv").config();
const express = require("express");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const { v4: uuid } = require("uuid");

const app = express();
app.use(express.json({ limit: "2mb" }));

app.post("/run", async (req, res) => {
  let dir = null;

  try {
    let { language, code, testCases = [], timeLimit = 5 } = req.body;

    const LANG_MAP = {
      "c++": "cpp",
      "c#": "csharp",
      js: "javascript",
      ts: "typescript",
      py: "python",
    };

    language = LANG_MAP[language?.toLowerCase()] || language?.toLowerCase();

    if (!language || !code) {
      return res.status(400).json({ error: "Invalid payload" });
    }

    if (!Array.isArray(testCases)) {
      testCases = [];
    }

    timeLimit = Number(timeLimit);
    if (!Number.isFinite(timeLimit) || timeLimit <= 0) {
      timeLimit = 5;
    }

    const id = uuid();
    dir = `/tmp/${id}`;
    fs.mkdirSync(dir, { recursive: true });

    const fileName =
      language === "java" ? "Main.java" : `main${getExtension(language)}`;
    const codePath = path.join(dir, fileName);
    const testsPath = path.join(dir, "tests.json");

    let finalCode = code;

    // ── Language wrappers ──────────────────────────────────────────────
    if (language === "python") {
      finalCode +=
        '\n\nif __name__ == "__main__":\n' +
        "    result = solution()\n" +
        "    if result is not None:\n" +
        "        print(result)\n";
    }

    if (
      (language === "cpp" || language === "c") &&
      !finalCode.includes("int main")
    ) {
      finalCode =
        "#include <bits/stdc++.h>\nusing namespace std;\n\n" +
        finalCode +
        "\n\nint main() {\n" +
        "    auto result = solve();\n" +
        "    cout << result << endl;\n" +
        "    return 0;\n" +
        "}\n";
    }

    if (language === "go" && !finalCode.includes("func main")) {
      finalCode =
        'package main\n\nimport "fmt"\n\n' +
        finalCode +
        "\n\nfunc main() {\n" +
        "    result := solve();\n" +
        "    fmt.Println(result)\n" +
        "}\n";
    }

    if (
      language === "javascript" &&
      !finalCode.includes("console.log") &&
      !finalCode.includes("process.stdout")
    ) {
      finalCode += "\n\nconsole.log(solution());\n";
    }
    // ──────────────────────────────────────────────────────────────────

    // Keeping your code log as requested
    console.log("=== FINAL CODE ===\n" + finalCode);

    fs.writeFileSync(codePath, finalCode);

    const normalizedTests = testCases.map((tc, index) => ({
      id: index + 1,
      input: String(tc?.input ?? ""),
      output: String(tc?.output ?? ""),
    }));

    fs.writeFileSync(
      testsPath,
      JSON.stringify(
        {
          language,
          timeLimit,
          tests: normalizedTests,
        },
        null,
        2,
      ),
    );

    console.log("TEST JSON:");
    console.log(fs.readFileSync(testsPath, "utf8"));

    // One container run for the whole submission
    const dockerArgs = [
      "run",
      "--rm",
      "--memory=512m",
      "--cpus=1",
      "--network=none",
      "-i",
      "-v",
      `${dir}:/submission`,
      "sandbox-runner",
      language,
      `/submission/${fileName}`,
      `/submission/tests.json`,
      String(timeLimit),
      "--batch",
    ];

    const dockerTimeoutMs = Math.max(
      30000,
      Math.ceil(timeLimit * Math.max(normalizedTests.length, 1) * 1500) + 10000,
    );

    const result = await runDocker(dockerArgs, "", dockerTimeoutMs);

    console.log("DOCKER RESULT:");
    console.log(result);

    const rawOutput = result.output || result.error || "";
    const batchResult = parseJsonOutput(rawOutput);

    if (batchResult && batchResult.error) {
      const cleanError = cleanErrorMessage(String(batchResult.error));
      const errLower = cleanError.toLowerCase();

      let status = "runtime_error";
      if (
        errLower.includes("time limit") ||
        errLower.includes("killed") ||
        errLower.includes("timed out") ||
        errLower.includes("timeout")
      ) {
        status = "time_limit_exceeded";
      } else if (isCompileError(language, errLower)) {
        status = "compilation_error";
      }

      const payload = { status, outputs: [] };
      if (status === "compilation_error") {
        payload.compilation_error = cleanError;
      } else {
        payload.error_message = cleanError;
      }

      return res.json(payload);
    }

    if (!batchResult || !Array.isArray(batchResult.outputs)) {
      return res.status(500).json({
        status: "runtime_error",
        error_message: "Batch runner returned invalid output.",
      });
    }

    const outputs = batchResult.outputs.map((o) => String(o ?? ""));

    if (outputs.length !== normalizedTests.length) {
      return res.status(500).json({
        status: "runtime_error",
        error_message: "Batch runner returned the wrong number of outputs.",
        outputs,
      });
    }

    let passed = 0;
    for (let i = 0; i < normalizedTests.length; i++) {
      if (normalizeOutput(outputs[i]) === normalizeOutput(normalizedTests[i].output)) {
        passed++;
      }
    }

    return res.json({
      status: passed === normalizedTests.length ? "accepted" : "wrong_answer",
      passed,
      total: normalizedTests.length,
      outputs,
    });
  } catch (err) {
    return res
      .status(500)
      .json({ status: "runtime_error", error_message: err.message });
  } finally {
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function cleanErrorMessage(msg) {
  if (!msg) return msg;
  return msg
    .replace(/\/submission\//g, "")
    .replace(/\/tmp\/[a-f0-9-]+(\/[^:\s]+)?/g, "")
    .trim();
}

function isCompileError(language, errLower) {
  if (language === "python") {
    return (
      errLower.includes("syntaxerror") ||
      errLower.includes("indentationerror") ||
      errLower.includes("taberror")
    );
  }
  if (language === "java") {
    return (
      !errLower.includes("exception in thread") &&
      !errLower.includes("\tat ") &&
      errLower.includes("error:")
    );
  }
  if (language === "c" || language === "cpp") {
    return (
      errLower.includes("error:") || errLower.includes("compilation failed")
    );
  }
  return errLower.includes("compilation") || errLower.includes("compile error");
}

function runDocker(args, stdinInput = "", timeoutMs = 30000) {
  return new Promise((resolve) => {
    const proc = execFile(
       "/usr/bin/docker",
      args,
      { timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          const errorOutput = stderr?.trim() || stdout?.trim() || err.message;
          resolve({ error: errorOutput, output: stdout?.trim() || "" });
          return;
        }
        resolve({ output: stdout.trim() });
      },
    );

    if (proc.stdin) {
      proc.stdin.write(stdinInput);
      proc.stdin.end();
    }
  });
}

function parseJsonOutput(raw) {
  if (!raw) return null;
  const text = String(raw).trim();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function normalizeOutput(value) {
  return String(value ?? "").replace(/\r\n/g, "\n").trim();
}

function getExtension(language) {
  const map = {
    python: ".py",
    cpp: ".cpp",
    c: ".c",
    java: ".java",
    javascript: ".js",
    typescript: ".ts",
    go: ".go",
    rust: ".rs",
    sql: ".sql",
  };
  return map[language] ?? ".py";
}

app.listen(5000, "0.0.0.0", () =>
  console.log("🚀 Judge HTTP API running on port 5000"),
);