# Synthetic MP3 fixtures

These files were generated locally from mathematical sine waves, with no
recorded voices, model data, metadata imported from another file, or third-party
media. Generation used the existing Windows FFmpeg build
`n9.0.1-11-ge47273f4d9-20260831` (libmp3lame). Run these commands from this directory
only to regenerate; tests read the committed bytes and do not need FFmpeg.

```sh
ffmpeg -hide_banner -loglevel error -nostdin -n -f lavfi -i 'sine=frequency=523:sample_rate=22050:duration=0.2' -map_metadata -1 -c:a libmp3lame -q:a 4 -id3v2_version 3 mono-vbr.mp3
ffmpeg -hide_banner -loglevel error -nostdin -n -f lavfi -i 'aevalsrc=0.2*sin(2*PI*440*t)|0.16*sin(2*PI*880*t):sample_rate=44100:duration=0.2:channel_layout=stereo' -map_metadata -1 -c:a libmp3lame -b:a 96k -id3v2_version 3 stereo-cbr.mp3
ffmpeg -hide_banner -loglevel error -nostdin -n -f lavfi -i 'sine=frequency=440:sample_rate=8000:duration=0.2' -map_metadata -1 -c:a libmp3lame -b:a 16k -write_xing 0 -id3v2_version 0 mono-bare.mp3
```

Observed with `ffprobe -v error -select_streams a:0 -show_frames -show_entries frame=nb_samples -of csv=p=0 FILE`:

| File | Audio packets | Decoded PCM frames | SHA-256 |
| --- | ---: | ---: | --- |
| `mono-vbr.mp3` (22,050 Hz, Xing) | 9 | 4,410 | `3872b2abc6ba7146b11124811e4f1790de3d397de3a87a75ff77855ec11504a4` |
| `stereo-cbr.mp3` (44,100 Hz, Info) | 9 | 8,820 | `69ddd11b39ece9858517b381ced08785a0b30f285bc397aba0c33cd991b08cf9` |
| `mono-bare.mp3` (8,000 Hz, no gapless metadata) | 5 | 2,880 | `bd85d89af64ce21b9f79482d870b679d01e017f41d9d30580aa82569d86af6c1` |

The FFprobe packet listing (`-show_packets -show_entries packet=pos,size`)
places the final complete stereo packet at byte 2,865 and the third bare
packet at byte 288. The corruption tests trim or change these committed bytes
in memory rather than storing separate damaged files.
