[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi 런타임

이연의 메신저 리드와 작업 레인은 upstream Pi로 실행하며 Herdr Core(`hc`)로
관리합니다. 서비스는 정확한 머신/터미널/세션 식별자와 영속 메일 상태를
관리합니다. 대기 상태나 수신 ACK만으로 전달·작업 완료를 판단하지 않습니다.

Bun, Node.js, upstream Pi, Herdr Core 및 프로바이더·메신저 인증을 준비하세요.

SenPI가 자신의 `pi` 명령을 유지하도록 원본 Pi를 별도 경로에 설치합니다.
지원 패키지는 `@earendil-works/pi-coding-agent` **1.8.x**이며 예시는 1.8.0으로 고정합니다.
설치기와 호스트는 심볼릭 링크를 해석하고 npm 패키지명·버전·CLI 진입점·보고 버전을
검증합니다. 래퍼나 SenPI/OMP 실행 파일은 거부합니다.

```sh
npm install --prefix "$HOME/.local/share/iyen/upstream-pi" @earendil-works/pi-coding-agent@1.8.0
export IYEN_PI_BINARY="$HOME/.local/share/iyen/upstream-pi/node_modules/.bin/pi"
"$IYEN_PI_BINARY" --version
# From the repository root; requires git, Bun 1.3+, Python 3, Node.js and hc:
bash install.sh
```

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
