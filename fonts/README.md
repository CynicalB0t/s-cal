# Fonts

`NotoSansSC-subset.ttf` is a subset of **Noto Sans SC** Regular (© 2014-2021 Adobe, with Reserved Font Name 'Source'), licensed under the SIL Open Font License 1.1 (`OFL.txt`).

It holds about 9,500 common Chinese characters (GB2312 + Big5 level 1, so simplified and traditional), Latin letters including accents and Vietnamese, and common punctuation. S_Cal loads it only when a PDF report contains names it can't print with the built-in PDF font. If a character is still missing, the app loads the full font from jsDelivr (`@expo-google-fonts/noto-sans-sc`).

Made with fontTools: `pyftsubset NotoSansSC_400Regular.ttf --text-file=chars.txt --unicodes=U+0020-007E,U+00A0-024F,U+1E00-1EFF,U+2010-2027,U+2030-203A,U+20AC,U+2122,U+3000-303F,U+FF00-FFEF --no-hinting --layout-features='' --drop-tables+=GSUB,GPOS,GDEF,BASE,VORG,vhea,vmtx,STAT`
