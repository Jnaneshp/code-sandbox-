require("dotenv").config();
const { Worker } = require("bullmq");
const { PrismaClient, CodeSubmissionStatus } = require("@prisma/client");
const { PrismaPg } = require("@prisma/adapter-pg");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const { v4: uuid } = require("uuid");

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

const connection = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: Number(process.env.REDIS_PORT || 6379),
  maxRetriesPerRequest: null,
};

console.log("🚀 Judge Worker running...");

new Worker(
  "submission-queue",
  async (job) => {
    const { submissionId } = job.data;
    if (!submissionId) throw new Error("Invalid job payload");

    console.log("📦 Processing submission:", submissionId);

    const submission = await prisma.coding_submissions.findUnique({
      where: { id: BigInt(submissionId) },
      include: { question: true, attempt: true },
    });

    if (!submission) throw new Error("Submission not found");

    const question = submission.question;
    const meta = question.metadata || {};

    const testCases = meta.hidden_test_cases?.length
      ? meta.hidden_test_cases
      : meta.sample_test_cases || [];

    if (!Array.isArray(testCases) || testCases.length === 0) {
      throw new Error("No test cases configured");
    }

    await prisma.coding_submissions.update({
      where: { id: submission.id },
      data: { status: CodeSubmissionStatus.running },
    });

    const id = uuid();
    const dir = `/tmp/${id}`;
    fs.mkdirSync(dir);

    let passed = 0;
    const testResults = [];
    let totalExecutionTime = 0;

    try {
      const ext = getExtension(submission.language);
      const fileName =
        submission.language === "java" ? "Main.java" : `main${ext}`;
      const codePath = path.join(dir, fileName);
      fs.writeFileSync(codePath, submission.source_code);

      const timeLimitSeconds = question.time_limit_seconds || 2;

      for (let t of testCases) {
        const inputPath = path.join(dir, "input.txt");
        fs.writeFileSync(inputPath, String(t.input ?? ""));

        const dockerArgs = [
          "run",
          "--rm",
          "--memory=512m",
          "--cpus=0.5",
          "--network=none",
          "-v",
          `${dir}:/submission`,
          "sandbox-runner",
          submission.language,
          `/submission/${fileName}`,
          `/submission/input.txt`,
          String(timeLimitSeconds),
        ];

        const start = Date.now();
        // runDocker now returns { output, stderr, error, status }
        const result = await runDocker(dockerArgs);
        const elapsed = Date.now() - start;
        totalExecutionTime += elapsed;

        // Compile/syntax error — abort all test cases immediately
        if (result.isCompileError) {
          await prisma.coding_submissions.update({
            where: { id: submission.id },
            data: {
              status: CodeSubmissionStatus.compile_error,
              error_message: result.stderr, // full compiler output with line numbers
              test_cases_passed: 0,
              total_test_cases: testCases.length,
            },
          });
          console.warn(
            "🔴 Compile error:",
            submissionId,
            result.stderr?.slice(0, 200),
          );
          return;
        }

        // Runtime error on a test case — mark and abort
        if (result.error) {
          const isTLE =
            result.error.toLowerCase().includes("time limit") ||
            result.error.toLowerCase().includes("killed");

          await prisma.coding_submissions.update({
            where: { id: submission.id },
            data: {
              status: isTLE
                ? CodeSubmissionStatus.time_limit_exceeded
                : CodeSubmissionStatus.runtime_error,
              error_message: result.stderr || result.error,
              test_cases_passed: passed,
              total_test_cases: testCases.length,
              execution_time_ms: totalExecutionTime,
              test_results: testResults,
            },
          });
          console.warn(
            "🔴 Runtime error:",
            submissionId,
            result.error?.slice(0, 200),
          );
          return;
        }

        const output = result.output;
        const isCorrect = output.trim() === String(t.output ?? "").trim();
        if (isCorrect) passed++;

        testResults.push({
          input: t.input,
          expected: t.output,
          output,
          passed: isCorrect,
          execution_time_ms: elapsed,
        });
      }

      const total = testCases.length;
      const pointsEarned =
        total > 0 ? (passed / total) * Number(submission.max_points) : 0;
      const finalStatus =
        passed === total
          ? CodeSubmissionStatus.accepted
          : CodeSubmissionStatus.wrong_answer;

      await prisma.coding_submissions.update({
        where: { id: submission.id },
        data: {
          status: finalStatus,
          test_cases_passed: passed,
          total_test_cases: total,
          execution_time_ms: totalExecutionTime,
          memory_used_mb: null,
          points_earned: pointsEarned,
          test_results: testResults,
        },
      });

      console.log("✅ Graded:", submissionId, `${passed}/${total}`);
    } catch (err) {
      const message = String(err.message || err);
      const isTLE = message.includes("timed out");

      await prisma.coding_submissions.update({
        where: { id: submission.id },
        data: {
          status: isTLE
            ? CodeSubmissionStatus.time_limit_exceeded
            : CodeSubmissionStatus.runtime_error,
          error_message: message,
        },
      });

      console.error("🔥 Grading failed:", message);
      throw err;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  { connection, concurrency: 2 },
);

/* ── Helpers ── */

/**
 * Runs Docker and returns { output, stderr, error, isCompileError }.
 * Never rejects — errors are returned as structured fields.
 */
function runDocker(args) {
  return new Promise((resolve) => {
    execFile(
      process.env.DOCKER_PATH || "/usr/bin/docker",
      args,
      { timeout: 15000 },
      (err, stdout, stderr) => {
        if (err) {
          const stderrLower = (stderr || "").toLowerCase();
          const isCompile = isCompileError(stderrLower);
          resolve({
            output: "",
            stderr: stderr || err.message,
            error: stderr || err.message,
            isCompileError: isCompile,
          });
          return;
        }
        resolve({
          output: stdout.trim(),
          stderr: "",
          error: null,
          isCompileError: false,
        });
      },
    );
  });
}

/**
 * Language-agnostic compile-error detection from stderr text (lowercased).
 */
function isCompileError(stderrLower) {
  return (
    stderrLower.includes("syntaxerror") ||
    stderrLower.includes("indentationerror") ||
    stderrLower.includes("taberror") ||
    stderrLower.includes("compilation failed") ||
    stderrLower.includes("compile error") ||
    (stderrLower.includes("error:") &&
      !stderrLower.includes("exception in thread") &&
      !stderrLower.includes("\tat "))
  );
}

function getExtension(language) {
  switch (language) {
    case "python":
      return ".py";
    case "javascript":
      return ".js";
    case "typescript":
      return ".ts";
    case "c":
      return ".c";
    case "cpp":
      return ".cpp";
    case "java":
      return ".java";
    case "go":
      return ".go";
    case "rust":
      return ".rs";
    default:
      throw new Error(`Unsupported language: ${language}`);
  }
}
