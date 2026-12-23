# Tweet Video Saver

A Tampermonkey userscript for downloading videos and GIFs from X (Twitter) posts and quoted posts.

## Features

- **Native download button right after Share** — matches X's current XDS/Tailwind UI as well as the classic layout, with automatic light/dark theme support.
- **Quoted post video support** — automatically shows the download button on posts quoting a video, even when the timeline only renders a video thumbnail (`*_video_thumb/`) without mounting a `<video>` element.
- **One-click best-quality download (Left-click)** — saves the highest-bitrate MP4 with a live progress badge on the button.
- **Multi-video & quality picker**:
  - When a post or quoted post contains multiple videos (or both the post and quote have videos), clicking opens a compact picker with source labels (`Post` / `Quote @user`), resolutions, and a **Download all** button.
  - **Right-click** (or `Shift + Click`) on the download button opens a quality/bitrate picker and lets you copy the direct MP4 URL.
- **Two-layer video resolution**:
  1. Passive interception of X's own GraphQL responses (`fetch` / `XMLHttpRequest` at `document-start`) — caches MP4 variants with zero extra requests, including protected/NSFW posts.
  2. Automatic fallback via `api.fxtwitter.com` if a post wasn't captured in the cache yet.
- **CSP / Trusted Types safe** — all UI elements are constructed via DOM APIs without `innerHTML`.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or Violentmonkey).
2. Click to install directly:
   **[Install tweet-video-saver.user.js](https://raw.githubusercontent.com/alexeygasenko/tweet-video-saver/main/tweet-video-saver.user.js)**
3. Confirm the installation and reload `x.com`.

## License

[MIT](LICENSE)
