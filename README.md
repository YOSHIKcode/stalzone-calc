# Stalzone — калькулятор закупки

Отдельное приложение для Windows: считает закупку мякоти и аномальной пыли, а на второй вкладке — расчёт прибыль.

**Скачать готовый `Stalzone.exe`:** [последний релиз](https://github.com/YOSHIKcode/stalzone-calc/releases/latest).

## Запуск

**Двойной клик по ярлыку `Stalzone` на рабочем столе** (или по файлу `Stalzone.exe`). Никакой установки не нужно — это один файл.

Обычный калькулятор скупки мякоти и подсчёт прибыли, опционально для каждого.

## Сохранение данных

Цены, количества и балансы сохраняются автоматически в:

```
%LOCALAPPDATA%\StalzoneCalc
```

Если захочешь начать с чистого листа — закрой приложение и удали эту папку.

## Исходники

Приложение написано на Rust (`tao` + `wry`, внутри — WebView2) и собирается в один `.exe`. Вся обвязка — нативное окно Windows, тёмный заголовок, один экземпляр, свой профиль WebView2; интерфейс — те же HTML/CSS/JS, что и раньше.

- `rust/` — проект приложения:
  - `rust/src/main.rs` — окно, WebView2, виртуальный хост `https://stalzone.app`, ресурсы, лог, single-instance;
  - `rust/web/` — интерфейс: `index.html`, `styles.css`, `app.js`, `img/`;
  - `rust/app.ico` — иконка окна и `.exe`;
  - `rust/WebView2Loader.dll` — x64-загрузчик WebView2, встраивается в бинарник;
  - `rust/vendor/webview2-com-sys/` — локальная копия крейта с патчем: вместо линковки `WebView2Loader.dll` функции загружаются из встроенной DLL во время старта (чтобы `.exe` оставался одним файлом).
- `Stalzone.exe` — собранное приложение (его и запускает ярлык с рабочего стола).

### Сборка

Нужны Rust с GNU-тулчейном (`stable-x86_64-pc-windows-gnu`) и MinGW-w64 (`dlltool.exe`, `windres.exe`) в `PATH`:

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:USERPROFILE\mingw64\mingw64\bin;$env:PATH"
cd rust
cargo build --release
```

Результат — `rust\target\release\stalzone.exe`; скопируй его поверх `Stalzone.exe`. Иконка и веб-ресурсы уже встроены в бинарник, рядом ничего не нужно.
