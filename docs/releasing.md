# Releasing @upstash/mcp-box

The release workflow targets the public `upstash/mcp-box` repository and the `@upstash/mcp-box` npm package. Review both names and the MIT license before the first release. Keep account credentials out of the repository.

## Prepare a release

1. Select a stable version. For the first release, verify `0.1.0` in `package.json` and `package-lock.json`. For subsequent releases, use `npm version patch --no-git-tag-version` or choose the appropriate increment. The CLI and MCP clients read the package version.
2. Move the unreleased changes in [the changelog](../CHANGELOG.md) under the version and release date. Review the README links, skill and installed CLI help. Submit the changes through a reviewed pull request to `main`.
3. On a clean checkout of the reviewed commit, run the checks below. Check npm audit findings and inspect the package file list. Use [the live suite](../CONTRIBUTING.md#optional-live-tests) when testing a deployment or gateway change.
4. Create and push an annotated tag named `v` followed by the exact package version, such as `v0.1.0`, on the reviewed commit.

```sh
npm ci --ignore-scripts
npm run check
npm audit
version=$(node -p "require('./package.json').version")
archive="./upstash-mcp-box-$version.tgz"
tar -tzf "$archive"
npm publish "$archive" --access public --ignore-scripts --dry-run
```

## First publication

If the npm package does not exist yet, an authorized Upstash maintainer can bootstrap it with an npm account that can publish to `@upstash`. Verify the logged-in account, registry, release tag and archive from the previous step. The following command publishes that version publicly.

```sh
npm publish "$archive" --access public --ignore-scripts
```

Use the organization’s npm authentication and two-factor settings. Skip the workflow for an already published version.

## Configure trusted publishing

- In GitHub, protect `main` and release tags. Create the `npm` environment, restrict deployments to reviewed version tags and configure release reviewers.
- In the npm package settings, add a [trusted publisher](https://docs.npmjs.com/trusted-publishers/) for GitHub Actions with owner `upstash`, repository `mcp-box`, workflow `release.yml` and environment `npm`. Enable direct publishing for this workflow. It uses GitHub OIDC and needs no stored npm token.
- Keep [.github/workflows/release.yml](../.github/workflows/release.yml) on the default branch. The workflow uses Node 24 on a GitHub-hosted runner. Only the publish job has `id-token: write`.

## Subsequent releases

Dispatch **Publish to npm** for the new version tag after CI passes. For example, with the GitHub CLI and the version variable from the preparation step, run the following command.

```sh
gh workflow run release.yml --repo upstash/mcp-box --ref "v$version"
```

The workflow checks the tag against the package version, tests the archive and records its digest. The publish job verifies that digest and publishes the same archive with provenance. Verify the version and integrity with `npm view "@upstash/mcp-box@$version" version dist.integrity` and add the release notes to GitHub. If publication is interrupted, check the registry before retrying. Published versions cannot be reused.
