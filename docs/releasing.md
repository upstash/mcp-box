# Releasing @upstash/mcp-box

The release workflow targets the public `upstash/mcp-box` repository and the `@upstash/mcp-box` npm package. Review both names and the MIT license before the first release. Keep account credentials out of the repository.

## Prepare a release

1. Select a stable version. The release tag sets it: the workflow writes the tag's version into `package.json` and `package-lock.json` before building, so the version in the repository does not need to change. The CLI and MCP clients read the package version.
2. Move the unreleased changes in [the changelog](../CHANGELOG.md) under the version and release date. Review the README links, skill and installed CLI help. Submit the changes through a reviewed pull request to `main`.
3. On a clean checkout of the reviewed commit, run the checks below. Check npm audit findings and inspect the package file list. Use [the live suite](../CONTRIBUTING.md#optional-live-tests) when testing a deployment or gateway change.
4. Create and push an annotated tag named `v` followed by the version, such as `v0.1.1`, on the reviewed commit. Pushing the tag publishes the release.

```sh
npm ci --ignore-scripts
npm run check
npm audit
version=$(node -p "require('./package.json').version")
archive="./upstash-mcp-box-$version.tgz"
tar -tzf "$archive"
npm publish "$archive" --access public --ignore-scripts --dry-run
```

## Trusted publishing

The npm package has a [trusted publisher](https://docs.npmjs.com/trusted-publishers/) for GitHub Actions with owner `upstash`, repository `mcp-box` and workflow `release.yml`. The workflow publishes with GitHub OIDC and needs no stored npm token. Only the publish job has `id-token: write`. Protect `main` and release tags in GitHub so that only maintainers can push a version tag.

## Publish

Pushing a `v*` tag runs **Publish to npm**. The workflow accepts only stable `vX.Y.Z` tags, sets the package version from the tag, tests the archive and records its digest. The publish job verifies that digest and publishes the same archive with provenance. Verify the version and integrity with `npm view "@upstash/mcp-box@$version" version dist.integrity` and add the release notes to GitHub. If publication is interrupted, check the registry before retrying. Published versions cannot be reused.
