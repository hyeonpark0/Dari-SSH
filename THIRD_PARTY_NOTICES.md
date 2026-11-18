# Third party notices

## Bundled libraries

`dist/extension.js` contains these npm packages (all permissive licenses; full texts in each package):

| Package | License |
|---|---|
| ssh2 (Brian White) | MIT |
| asn1 | MIT |
| bcrypt-pbkdf | BSD-3-Clause |
| ssh-config | MIT |
| shell-quote | MIT |
| js-yaml | MIT |
| basic-ftp (Patrick Juchli) | MIT |

## Tabby

Parts of this extension are ported from or modelled on Tabby (https://github.com/Eugeny/tabby):
`src/ssh/authSelection.ts` and `src/terminal/loginScripts.ts` (ported), and the authentication order, passphrase caching and
shell session handling in `src/ssh/connection.ts` and `src/terminal/sshPty.ts` (re-implemented).

```
The MIT License (MIT)

Copyright (c) 2017 Tabby Developers

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Bundled npm packages

`dist/extension.js` bundles `ssh2` (MIT, Copyright Brian White), its dependencies
`asn1` (MIT), `bcrypt-pbkdf` (BSD-3-Clause), `safer-buffer` (MIT), `tweetnacl` (Unlicense),
`ssh-config` (MIT), `shell-quote` (MIT) and `basic-ftp` (MIT, Copyright Patrick Juchli).
