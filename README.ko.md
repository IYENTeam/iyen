[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi 런타임

이연의 메신저 리드와 작업 레인은 upstream Pi로 실행하며 Herdr Core(`hc`)로
관리합니다. 서비스는 정확한 머신/터미널/세션 식별자와 영속 메일 상태를
관리합니다. 대기 상태나 수신 ACK만으로 전달·작업 완료를 판단하지 않습니다.

## 빠른 시작

머신 한 대를 운영자 머신으로 설정합니다. 이 머신에서 서비스, Pi 리드, Slack 연결이
모두 실행됩니다. 아래 단계는 새 Linux 머신에서 처음부터 끝까지 실제로 실행해 확인했습니다.

### 1. 준비물

git, Python 3, npm이 포함된 Node.js, [Herdr Core](https://herdr.dev/core/)
(`hc` 또는 `herdr-core`)가 필요합니다. bun과 upstream Pi는 설치기가 직접 설치합니다.

### 2. 설치

```sh
curl -fsSL https://raw.githubusercontent.com/changeroa/iyen/main/install.sh | bash
# 또는 이 저장소를 클론했다면: bash install.sh
```

설치기는 저장소를 `~/.dori/src`에 받고, `iyen`·`dori-mode` 스킬을
`~/.agents/skills`에 연결하고, `iyen` CLI를 `~/.bun/bin`에 설치합니다. upstream Pi
1.8.0은 `~/.local/share/iyen/upstream-pi`에 따로 설치하므로 PATH에 있는 `pi`
(SenPI/OMO 등)는 건드리지도 쓰지도 않습니다. `~/.config/iyen/pi.json`은 없을 때만
만듭니다. 설치 후 새 셸을 열어 `~/.bun/bin`이 PATH에 들어오게 한 뒤 확인하세요.

```sh
iyen doctor   # "ok": true 가 나오면 정상
```

### 3. 모델 프로바이더 로그인

```sh
~/.local/share/iyen/upstream-pi/node_modules/.bin/pi
# Pi 안에서: /login → 프로바이더 선택 → 로그인 완료 → /quit
```

브라우저가 없는 머신에서는 "Copy code login"을 골라 표시되는 URL로 로그인한 뒤 코드를
붙여넣습니다. Claude 구독을 Pi 같은 서드파티 하니스에서 쓰면 플랜 한도가 아니라
Claude extra usage에서 토큰당 과금된다고 Pi가 안내합니다.

### 4. 메신저 봇 만들기

연결할 메신저를 하나 이상 고르고, 각각 봇을 만들어 토큰과 내 사용자 ID를 준비합니다
([메신저별 자세한 절차](skills/dori-mode/references/setup.md#messengers)).

- **Slack:** <https://api.slack.com/apps> → **Create New App** → **Paste a manifest**에
  [`slack-app-manifest.json`](skills/dori-mode/references/slack-app-manifest.json)을 붙여넣고 → **Install**.
  Bot User OAuth Token(`xoxb-`)을 복사합니다. Basic Information → App-Level Tokens에서
  `connections:write`로 토큰(`xapp-`)을 만듭니다. 내 ID: 프로필 → ⋯ → 멤버 ID 복사.
- **Telegram:** @BotFather에게 `/newbot`을 보내고 토큰을 복사합니다. 그룹 대화도 받으려면
  `/setprivacy` → Disable. 내 ID: @userinfobot에게 메시지. 새 봇에게도 메시지를 한 번 보내 두세요.
- **Discord:** <https://discord.com/developers/applications> → New Application → Bot에서 토큰을
  재발급해 복사하고 **Message Content Intent**를 켭니다. OAuth2 → URL Generator에서 `bot`과
  View Channels, Send Messages, Read Message History, Add Reactions 권한으로 URL을 만들어
  서버에 초대합니다. 내 ID: 개발자 모드 → 내 프로필 우클릭 → 사용자 ID 복사.

### 5. 연결

토큰은 표준 입력으로 저장합니다(`~/.config/iyen/secrets.env`, 권한 600). 그다음 메신저를
연결합니다. `iyen setup`은 토큰을 확인하고 설정을 쓰며, `--greeting`을 주면 봇이 나에게
첫 인사를 보냅니다.

```sh
printf %s 'xoxb-...' | iyen setup secret --name DORI_SLACK_TOKEN
printf %s 'xapp-...' | iyen setup secret --name DORI_SLACK_APP_TOKEN
iyen setup slack --owner U0123456789 --greeting "안녕하세요, 이연이에요. 연결됐어요."

printf %s '123:ABC...' | iyen setup secret --name DORI_TELEGRAM_TOKEN
iyen setup telegram --owner 123456789

printf %s 'MTIz...' | iyen setup secret --name DORI_DISCORD_TOKEN
iyen setup discord --owner 123456789012345678
```

이연이 일반 대화를 맥락으로 따라갈 채널은 `--ambient 채널ID`(여러 번 가능)로,
소유자 외 다른 사람과도 대화하게 하려면 `--guests`로 지정합니다. 이연은 자기에게 온
메시지를 받으면 👀 리액션을 남기고, Slack에서는 ambient 채널에서 받아들인 소유자의
글에도 남깁니다.

### 6. 실행과 테스트

```sh
# 터미널 1: 서비스 (계속 실행해 두세요. hc 터미널이나 프로세스 관리자 권장)
iyen serve

# 터미널 2: 리드를 띄우고 상태 확인
iyen pi --model MODEL --effort low --cwd ~/iyen-work
iyen health   # target.verified true, delivery "ready", 모든 ingress가 "running"이면 정상
```

봇에게 DM을 보내면 리드가 같은 스레드로 답합니다. 멈출 때는 리드의 hc 터미널을 먼저
종료하고 `iyen serve`를 끕니다.

### 문제 해결

- `iyen health`에서 ingress가 `failed`이면 해당 어댑터를 직접 실행해 오류를 확인하세요
  (예: `iyen ingress telegram`, Ctrl+C로 종료).
- hc 터미널 안에서 `env: 'bun': No such file or directory`가 나오면 bun 설치 전에
  hc 서버가 떠 있던 경우입니다. PATH를 명시하거나(`hc run -- env PATH="$PATH" iyen serve`)
  hc를 재시작하세요.
- `Managed Pi launch outcome unknown`이 나오면 이전 실행이 호스트 터미널을 남긴
  경우입니다. 그 터미널을 지우지 말고 같은 인자로 `iyen pi`를 다시 실행하면 서비스가
  정리합니다.
- 소유자가 아닌 사람의 메시지는 `--guests`로 설정하지 않으면 의도적으로 무시합니다.
- 음성 메시지는 텍스트로 변환하지 않습니다.

## 고급 설정

설치기는 bun이 없으면 설치하고, SenPI/OMO가 자신의 `pi` 명령을 유지하도록 원본 Pi를
별도 경로(`~/.local/share/iyen/upstream-pi`)에 설치합니다. 지원 패키지는
`@earendil-works/pi-coding-agent` **1.8.x**이며 기본으로 1.8.0을 설치합니다
(`IYEN_PI_VERSION`, `IYEN_PI_PREFIX`). 이미 설치한 upstream Pi를 쓰려면
`IYEN_PI_BINARY`에 CLI 절대 경로를 지정하세요. 설치기와 호스트는 심볼릭 링크를 해석하고
npm 패키지명·버전·CLI 진입점·보고 버전을 검증합니다. 래퍼나 SenPI/OMP 실행 파일은 거부합니다.
Herdr Core가 `herdr-core`로만 설치돼 있으면 `~/.local/bin/hc` 링크를 만듭니다.

각 머신의 절대 경로로 아래 값을 바꾸세요. `node`도 절대 경로여야 합니다.
수동 `bun link`는 설정을 만들지 않습니다. 설치기는 설정이 없을 때만 생성하고 기존 파일을 보존합니다.

```json
{
  "stateDir": "pi-state",
  "defaultCwd": "/absolute/project",
  "runtime": {"kind": "pi"},
  "local": {
    "binary": "/absolute/iyen/upstream-pi/node_modules/.bin/pi",
    "node": "/absolute/bin/node",
    "root": "/absolute/private/pi-hosts"
  },
  "machines": {
    "worker": {
      "binary": "/remote/iyen/upstream-pi/node_modules/.bin/pi",
      "node": "/remote/bin/node",
      "root": "/remote/private/pi-hosts"
    }
  }
}
```

로컬 세션도 Herdr Core로 관리합니다. `--on`이 없으면 `local`, `--on worker`이면
`machines.worker`를 사용합니다. 대상 머신에 Node.js와 원본 Pi 및 프로바이더 인증을 준비하세요.
`hc machine ls --json`으로 이름을 확인합니다. 원격 경로와 cwd는 원격 파일시스템 기준입니다.
서비스는 운영자 머신에서 실행하며 원격 실패 시 로컬로 대체하지 않습니다. 선택적인 `agentDir`은
각 머신의 절대 Pi 프로필 경로입니다. SenPI와 기본 인증 상태를 공유한다면 별도 프로필을 지정하세요.

```sh
iyen doctor
iyen serve
# Separate operator shell:
iyen pi --model MODEL --effort LEVEL --cwd /absolute/project
iyen status lead
iyen health
```

설정은 `IYEN_PI_CONFIG` 또는 `${XDG_CONFIG_HOME:-$HOME/.config}/iyen/pi.json`을
사용하며 `IYEN_PI_STATE_DIR`로 Pi 상태 경로를 지정할 수 있습니다. 원격 머신은
`--on MACHINE`으로 선택합니다. 자세한 명령은 `iyen help`를 확인하세요.
설치된 `dori`도 같은 Pi 명령을 실행합니다.

`iyen codex`, `iyen omp`, 기존 Python 활성화 스크립트와 리드 실행·연결 경로는
제거되었습니다. Codex/OMP 설정·세션·메일·저널은 읽기 전용 기록으로 보존하고
별도 Pi 상태를 사용하세요. 과거 세션 ID를 Pi 대상으로 사용하거나 불확실한
메일을 자동 재전송하지 않습니다. 기존 운영 서비스는 별도로 이전해야 합니다.

실제 소유자 요청에 원래 스레드로 답하고, 지시된 Slack 메시지를 읽으면 이연
계정으로 `eyes` 반응을 남깁니다. 주변 대화를 새 작업으로 취급하지 않습니다.
작업 레인은 명확한 범위·모델·추론 수준·완료 조건으로 위임하고 실제 결과를 검증합니다.

[Setup](skills/dori-mode/references/setup.md) ·
[Commands](skills/dori-mode/references/scripts.md) ·
[Historical compatibility](skills/dori-mode/references/legacy-compat.md) ·
[Iyen skill](skills/iyen/SKILL.md)

```sh
cd skills/dori-mode/scripts
bun test
bun run typecheck
```

현재 이미 연결된 대화형 네이티브 리드를 열려면 `iyen serve`가 실행 중인 상태에서
운영자 터미널에서 `iyen open`을 실행하세요. 서비스 health와 정확한 HC 주소·인스턴스·
세션·cwd를 검증한 뒤 표준 입출력을 상속해 연결합니다. HC의 `Ctrl+\`로 터미널 연결을
해제해도 리드와 소유권은 유지됩니다. 새 세션을 만들거나 암묵적으로 인계하지 않습니다.
대상·실행 옵션을 받지 않으며 Pi 내부의 scoped bridge에서는 사용할 수 없습니다.

`iyen pi --model MODEL --effort LEVEL ...`은 관리형 RPC 리드를 시작하거나 재개합니다.
이 모드에는 `iyen open`으로 표시할 대화형 TUI가 없으므로 `iyen status lead`와
`iyen health`로 확인하세요. 대화형 네이티브 리드는 `iyen prepare`로 준비한 뒤
`iyen lead-attach`로 정확한 식별자를 명시해 연결합니다. 기존 연결을 바꾸려면 명시적인
인계 또는 detach가 필요합니다. 검증된 연결이 없거나 RPC 리드이면 `iyen open`은
소유권을 변경하지 않고 실패합니다. [네이티브 Pi 준비](skills/dori-mode/references/pi-native-prepare.md)를 참고하세요.

MIT.
