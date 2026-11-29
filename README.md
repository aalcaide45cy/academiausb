# AulaPortátil (academiausb)

Reproductor **portable** de cursos en vídeo que vive en un pendrive junto a los cursos.
Notas con marca de tiempo, comentarios por lección, progreso y búsqueda global, con una
base de datos SQLite **por curso** guardada junto a sus vídeos.

## Funciones

- Varias carpetas de cursos: bibliotecas (cada subcarpeta es un curso) o cursos sueltos.
  Las subcarpetas de un curso son secciones.
- Orden manual con arrastrar y soltar (y flechas ↑↓ en táctil) de cursos, secciones y lecciones.
  El orden de cursos va en `app/config.json`; el de lecciones, en la tabla `item_order` del curso.
- Escala independiente de interfaz y de texto (por dispositivo).
- Reproductor con velocidad (pasos de 0,1×: C/Z/X), atajos flotantes sobre el vídeo, subtítulos `.srt`/`.vtt`, reanudar donde lo dejaste,
  pasar a la siguiente lección automáticamente y atajos de teclado.
- **Notas con tiempo**: guardan el momento exacto; al pulsarlas el vídeo salta ahí.
  Colores, etiquetas y captura de pantalla del vídeo adjunta.
- **Comentarios** por lección que se acumulan con su fecha.
- Búsqueda y filtros (texto sin tildes, curso, tipo, color, etiqueta, fechas, con captura)
  en cada lección y en la **vista global** de todos los cursos.
- Progreso por curso (%), «seguir viendo» y «siguiente lección».
- Exportar a Markdown (descarga o guardado en la carpeta del curso, con capturas) y PDF.
- Copias de seguridad automáticas de cada base de datos (`.curso-backups/`, 15 últimas).
- Aviso de formatos no compatibles con iPhone/iPad/Apple TV (MKV, AVI…).
- **Modo servidor**: comparte los cursos en la red local para iPhone, iPad, Apple TV
  (vía AirPlay o VLC) y cualquier navegador, con PIN opcional y código QR.
- Materiales (PDF, etc.) de cada carpeta enlazados en el temario.

- Mover sin perder datos: vídeos/secciones dentro del curso (nombre+tamaño, tamaño, nombre o
  nombre sin extensión), cursos enteros (se buscan por `course_uuid` guardado en su `.curso.db`)
  y vídeos entre cursos (se trasladan notas, comentarios, progreso y estadísticas).
- Copiar o mover cursos completos a otra carpeta/unidad (`transfer.go`): copia a una carpeta
  temporal, verifica SHA-256 de cada archivo, renombra, y solo al mover borra el origen
  (primero lo aparta con un rename para detectar archivos en uso). Ante cualquier error, para.
- Marcas de notas personalizables (color + emoji + texto, hasta 30), mini reproductor que
  sigue sonando al cambiar de pestaña, bucle A‑B, favoritas y «repasar más tarde», estadísticas con racha,
  modo repaso con tarjetas, buscador rápido Ctrl+K, portadas de curso, conversión a MP4 con
  ffmpeg (descargado a `app/ffmpeg/`).
- Windows: sin consola, con icono en la bandeja del sistema. Mac: `AulaPortatil.app` sin Terminal.

## Datos

`<curso>/.curso.db` (SQLite, modo journal DELETE + synchronous FULL para pendrives exFAT):

- `lessons`: ruta relativa (con `/`), nombre, tamaño, duración, posición, completada.
  Si un vídeo se renombra o se mueve, se reconoce por nombre+tamaño o por tamaño único,
  así no se pierden notas. Las lecciones desaparecidas se conservan (`missing=1`).
- `notes` (tiempo, texto, color, etiquetas, captura JPEG) y `comments`.

La configuración va en `app/config.json` y guarda la carpeta de cursos **relativa al pendrive**,
así funciona aunque cambie la letra de unidad o el punto de montaje.

## Arquitectura

Un único ejecutable en Go sin dependencias (SQLite en Go puro, `modernc.org/sqlite`) con la
interfaz web embebida (`web/`, JavaScript sin frameworks ni internet). Al abrirse sirve la
interfaz en `127.0.0.1:8737` y la abre como ventana de app con Edge/Chrome (o el navegador
predeterminado). El modo servidor abre un segundo puerto (`8738`) en la red local; desde ahí no
se puede cambiar la configuración ni cerrar la app.

## Compilar

```bash
./build.sh   # requiere Go 1.22+; genera dist/AulaPortatil-USB/ y dist/AulaPortatil-USB.zip
```

Contenido del pendrive generado:

```
AulaPortatil.exe                         Windows
AulaPortatil (Mac).command               Mac (Apple Silicon e Intel)
AulaPortatil (Linux).sh                  Linux
AulaPortatil Modo servidor (*.bat|.command)
app/                                     binarios y config.json
Cursos/                                  tus cursos
LEEME.txt
```

Desarrollo: `go run . -base /ruta/de/prueba` (opciones: `-cursos`, `-servidor`, `-sin-navegador`, `-puerto`).

## Pendiente / siguientes fases

- App nativa para iPad que lea el pendrive directamente por USB‑C sin ordenador
  (necesita un Mac con Xcode y cuenta de desarrollador de Apple para instalarla).
- App nativa para Apple TV (hoy se usa AirPlay o VLC con el modo servidor).
