<div align="center">

<h1 align="center">Vertical Tabs&nbsp;&nbsp;<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="icons/icon.svg">
  <img src="docs/vertical-tabs-logo.gif" width="64" height="64" align="absmiddle" alt="">
</picture></h1>

Вертикальные вкладки для Firefox с вложенными группами, медиаплеером и восстановлением сессии.

[**Скачать XPI**](https://github.com/Suchmypin/vertical-tabs/releases/latest/download/vertical-tabs.xpi) · [Установка](#установка) · [Тема Firefox](#тема-firefox) · [English](README.en.md)

[![Релиз](https://img.shields.io/github/v/release/Suchmypin/vertical-tabs)](https://github.com/Suchmypin/vertical-tabs/releases/latest)
[![Тесты](https://github.com/Suchmypin/vertical-tabs/actions/workflows/test.yml/badge.svg)](https://github.com/Suchmypin/vertical-tabs/actions/workflows/test.yml)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/firefox-sidebar-5.25.8-dark.png">
  <img src="docs/firefox-sidebar-5.25.8-light.png" alt="Firefox с настроенным оформлением, боковой панелью Vertical Tabs, вложенными группами и плеером">
</picture>

[Светлая тема](docs/firefox-sidebar-5.25.8-light.png) · [Тёмная тема](docs/firefox-sidebar-5.25.8-dark.png)

## Возможности

- **Вкладки.** Вложенные группы, перетаскивание и правила автогруппировки.
- **Звук.** Общий медиаплеер и громкость звука и микрофона для каждой вкладки.
- **Сессия.** Автосохранение окон, вкладок и групп с восстановлением из резервных копий.
- **Оформление.** Темы Firefox, свои цвета и фон панели.

## Установка

Для неподписанного XPI нужен **Firefox 140+ Developer Edition** или **Nightly**.

1. Скачайте файл `vertical-tabs.xpi` из [последнего релиза](https://github.com/Suchmypin/vertical-tabs/releases/latest).
2. В `about:config` установите `xpinstall.signatures.required` в `false`.
3. В меню на странице `about:addons` выберите «Установить дополнение из файла…» и откройте XPI.

## Тема Firefox

На скриншотах Firefox оформлен скриптом [`userchrome/install.sh`](userchrome/install.sh). Скрипт скрывает горизонтальную полосу вкладок и верхний заголовок над панелью расширения. Он работает на Linux и macOS.

```sh
git clone https://github.com/Suchmypin/vertical-tabs.git
cd vertical-tabs
./userchrome/install.sh
```

Выберите профиль, если скрипт спросит, и перезапустите Firefox. Чтобы убрать оформление, запустите `./userchrome/install.sh --uninstall`.

## Обратная связь

[Вопросы и обсуждения](https://github.com/Suchmypin/vertical-tabs/discussions) · [Сообщить об ошибке](https://github.com/Suchmypin/vertical-tabs/issues/new/choose) · [Как помочь проекту](CONTRIBUTING.md) · [MIT](LICENSE)
