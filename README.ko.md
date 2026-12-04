[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi 런타임

이연의 메신저 리드와 작업 레인은 upstream Pi로 실행하며 Herdr Core(`hc`)로
관리합니다. 서비스는 정확한 머신/터미널/세션 식별자와 영속 메일 상태를
관리합니다. 대기 상태나 수신 ACK만으로 전달·작업 완료를 판단하지 않습니다.

Bun, Node.js, upstream Pi, Herdr Core 및 프로바이더·메신저 인증을 준비하세요.

```sh
cd skills/dori-mode/scripts
bun install --frozen-lockfile
bun link

iyen doctor
iyen serve
# Separate operator shell:
iyen pi --model MODEL --effort LEVEL --cwd /absolute/project
iyen status lead
iyen health
```

설정은 `IYEN_PI_CONFIG` 또는 `${XDG_CONFIG_HOME:-~/.config}/iyen/pi.json`을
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

MIT.
