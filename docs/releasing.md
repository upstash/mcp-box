# Releasing @upstash/mcp-box

Pushing a Git tag matching `v*` starts **Publish to npm**. The workflow accepts stable `vX.Y.Z` tags and sets the package version from the tag. Pushing a branch or merging a pull request does not publish.

## Prepare the release

1. Check `npm view @upstash/mcp-box versions --json` and choose an unused version. Set the candidate version with `npm version X.Y.Z --no-git-tag-version` and review the corresponding [changelog](../CHANGELOG.md) entry. Keep both package manifests in sync.
2. Review the README, agent skill, CLI help and screenshots. Update [dashboard examples](../CONTRIBUTING.md#browser-checks) if the UI changed. Check that the release includes new source files, dashboard assets, Redis scripts and tests.
3. Merge the reviewed changes to `main` and check CI on the exact commit. For deployment or gateway changes, review the [live tests](../CONTRIBUTING.md#optional-live-tests) and their resource requirements.
4. Rehearse the release in a disposable, clean checkout of that commit. The rehearsal reads the candidate version from the package manifest. Confirm the intended tag matches it.

```sh
version=$(node -p "require('./package.json').version")
npm ci --ignore-scripts
npm run check
npx playwright install chromium --only-shell
npm run test:browser
npm audit
archive="./upstash-mcp-box-$version.tgz"
tar -tzf "$archive"
npm publish "$archive" --access public --ignore-scripts --dry-run
```

## Verify publishing access

- The workflow requests npm provenance. Verify that `upstash/mcp-box` is public and the repository URL in `package.json` matches it. [npm’s provenance requirements](https://docs.npmjs.com/trusted-publishers/#automatic-provenance-generation) exclude private repositories.
- In the npm settings for `@upstash/mcp-box`, verify the [GitHub Actions trusted publisher](https://docs.npmjs.com/trusted-publishers/) has owner `upstash`, repository `mcp-box`, workflow `release.yml` and permission to publish directly. The publish job uses OIDC without a stored npm token or a GitHub environment.
- Protect `main` and version tags so only maintainers can trigger a release. Use the reviewed commit on `main`. A tag can also point to a commit on another branch.

## Publish and verify

Create an annotated `vX.Y.Z` tag at the reviewed commit and push that specific tag. The workflow tests the package, records its digest and publishes the verified archive. Check the run in GitHub Actions, verify `npm view "@upstash/mcp-box@$version" version dist.integrity` and test `npx "@upstash/mcp-box@$version" --version`. Add the release notes to GitHub.

If publication is interrupted, check the registry before retrying. A published version cannot be reused.
