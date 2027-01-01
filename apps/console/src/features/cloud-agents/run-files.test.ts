import { describe, expect, test } from "bun:test";

import { bytesToBase64, checkRunFiles, cleanFileName, encodeRunFiles, mergeFiles, RUN_FILES_MAX_BYTES } from "./run-files";

const MB = 1024 * 1024;

describe("run input files", () => {
  test("at most 10 files and 3 MB together; no empty files or clashing names", () => {
    expect(checkRunFiles([])).toBeNull();
    expect(checkRunFiles([{ name: "a.csv", size: 2 * MB }, { name: "b.csv", size: MB }])).toBeNull();
    expect(checkRunFiles([{ name: "a.csv", size: 2 * MB }, { name: "b.csv", size: MB + 1 }])).toBe("The files add up to 3.0 MB; a run takes at most 3 MB.");
    expect(checkRunFiles([{ name: "big.pdf", size: RUN_FILES_MAX_BYTES * 2 }])).toContain("at most 3 MB");
    expect(checkRunFiles(Array.from({ length: 11 }, (_, index) => ({ name: `f${index}.txt`, size: 1 })))).toBe("At most 10 files per run. Remove 1.");
    expect(checkRunFiles([{ name: "empty.txt", size: 0 }])).toBe("empty.txt is empty.");
    expect(checkRunFiles([{ name: "a b.txt", size: 1 }, { name: "a_b.txt", size: 2 }])).toBe("Two files would be saved as a_b.txt. Rename one.");
  });

  test("names lose folders and unsafe characters", () => {
    expect(cleanFileName("C:\\Users\\me\\Relatório final.pdf")).toBe("Relatorio_final.pdf");
    expect(cleanFileName("../../etc/passwd")).toBe("passwd");
    expect(cleanFileName(".env")).toBe("env");
    expect(cleanFileName("///")).toBe("file");
  });

  test("picking the same file twice keeps one", () => {
    const a = { name: "a.csv", size: 3, lastModified: 1 };
    const b = { name: "b.csv", size: 4, lastModified: 1 };
    expect(mergeFiles([a], [a, b])).toEqual([a, b]);
  });

  test("files go as base64 with their type", async () => {
    expect(bytesToBase64(new TextEncoder().encode("hello"))).toBe("aGVsbG8=");
    const large = new Uint8Array(100_000).fill(65);
    expect(atob(bytesToBase64(large)).length).toBe(100_000);
    const encoded = await encodeRunFiles([new File(["id,total\n1,10\n"], "leads list.csv", { type: "text/csv" }), new File(["x"], "notes")]);
    expect(encoded).toEqual([
      { name: "leads_list.csv", contentBase64: btoa("id,total\n1,10\n"), mimeType: "text/csv" },
      { name: "notes", contentBase64: btoa("x") },
    ]);
    await expect(encodeRunFiles([new File([""], "empty.txt")])).rejects.toThrow("empty.txt is empty.");
  });
});
