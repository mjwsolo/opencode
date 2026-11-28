import { expect, test } from "bun:test"
import { permissionPresentation } from "../../src/util/permission"

test("preserves permission roots and self-contained metadata", () => {
  expect(permissionPresentation({ action: "external_directory", resources: ["/*"] })).toMatchObject({
    title: "Outside this project",
    lines: ["/"],
  })
  expect(permissionPresentation({ action: "external_directory", resources: ["C:/*"] }).lines).toEqual(["C:/"])
  expect(
    permissionPresentation({ action: "webfetch", resources: [], metadata: { url: "https://example.com" } }),
  ).toMatchObject({
    title: "Web fetch https://example.com",
    lines: [],
  })
  expect(permissionPresentation({ action: "websearch", resources: [], metadata: { query: "releases" } })).toMatchObject(
    {
      title: 'Web search "releases"',
      lines: ["Query: releases"],
    },
  )
})
