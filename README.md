<div align="center">

<img src="icons/icon.svg" width="72" alt="">

# Sidebar Tabs

Вертикальные вкладки Firefox с вложенными группами, медиаплеером и восстановлением сессии.

[**Скачать XPI**](https://github.com/Suchmypin/sidebar-tabs/releases/latest/download/sidebar-tabs.xpi) · [Установка](#установка) · [Релизы](https://github.com/Suchmypin/sidebar-tabs/releases)

[![Релиз](https://img.shields.io/github/v/release/Suchmypin/sidebar-tabs)](https://github.com/Suchmypin/sidebar-tabs/releases/latest)
[![Тесты](https://github.com/Suchmypin/sidebar-tabs/actions/workflows/test.yml/badge.svg)](https://github.com/Suchmypin/sidebar-tabs/actions/workflows/test.yml)

</div>

<p align="center">
  <img src="docs/panel-light.png" width="300" alt="Sidebar Tabs в светлой теме с вложенными группами и плеером">
  <img src="docs/panel-dark.png" width="300" alt="Sidebar Tabs в тёмной теме с вложенными группами и плеером">
</p>

## Возможности

- **Вкладки.** Вложенные группы, перетаскивание и правила автогруппировки.
- **Звук.** Общий медиаплеер и настройки громкости и микрофона для каждой вкладки.
- **Сессия.** Автосохранение окон, вкладок и групп. Резервные копии открывают недостающие вкладки.
- **Оформление.** Темы Firefox, свои цвета и фон панели.

## Установка

Для неподписанного XPI нужен **Firefox 140+ Developer Edition** или **Nightly**.

1. [Скачайте последнюю сборку](https://github.com/Suchmypin/sidebar-tabs/releases/latest/download/sidebar-tabs.xpi).
2. В `about:config` установите `xpinstall.signatures.required` в `false`.
3. В меню на странице `about:addons` выберите «Установить дополнение из файла…» и откройте XPI.

Встроенную горизонтальную полосу Firefox можно скрыть скриптом [`userchrome/install.sh`](userchrome/install.sh) на Linux и macOS.

## Разработка

```sh
./build.sh          # собрать XPI
npm test            # модульные тесты, Node.js 22+
npm run e2e         # сквозные тесты, Firefox Developer Edition
npm run screenshots # обновить снимки в docs/
```

[Плагины плеера](plugins/README.md) · [Лицензия MIT](LICENSE)
