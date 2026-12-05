# Two-slice Chrome comparison

The comparison serves both fixture revisions on loopback HTTP. It checks the four pages with riplh and Lighthouse 13.7.0. The output records each audit's score, display mode and failing element IDs. Any mismatch fails the command.

From the repository root, install the dependencies and build riplh with Node 24.

```sh
pnpm install --frozen-lockfile
pnpm build
```

Download Chrome for Testing 161.0.8200.0, extract it and point `CHROME_PATH` to its executable before running `pnpm test:chrome`. [Linux x64](https://storage.googleapis.com/chrome-for-testing-public/161.0.8200.0/linux64/chrome-linux64.zip), [Windows x64](https://storage.googleapis.com/chrome-for-testing-public/161.0.8200.0/win64/chrome-win64.zip), [macOS arm64](https://storage.googleapis.com/chrome-for-testing-public/161.0.8200.0/mac-arm64/chrome-mac-arm64.zip), [macOS x64](https://storage.googleapis.com/chrome-for-testing-public/161.0.8200.0/mac-x64/chrome-mac-x64.zip).
