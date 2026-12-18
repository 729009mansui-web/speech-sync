# 模型探针实测

命令行每组在独立进程中运行。冷启动计入模型构造，音频读取在计时前完成。Pass 2 的 RTF 含 VAD，时间戳保持模型原值，缺失字段以 null 表示。

```json
{
  "timestamp": "2026-12-18T08:40:13.457Z",
  "host": {
    "platform": "linux",
    "release": "6.19.8-surface-3",
    "arch": "x64",
    "node": "v24.15.0",
    "availableParallelism": 4
  },
  "dependency": "1.12.20",
  "measurements": [
    {
      "pass": "zipformer",
      "numThreads": 1,
      "testWav": "1.wav",
      "coldStartMs": 5130.576658999999,
      "elapsedMs": 392.1393959999996,
      "audioSeconds": 5.1,
      "rtf": 0.07689007764705874,
      "peakRssKiB": 329868,
      "results": [
        {
          "startSample": 0,
          "sampleCount": 81600,
          "fields": {
            "text": "这是第一种第二种叫呃与 ALWAYS ALWAYS什么",
            "tokens": [
              "这",
              "是",
              "第",
              "一",
              "种",
              "第",
              "二",
              "种",
              "叫",
              "呃",
              "与",
              " ALWAYS",
              " ALWAYS",
              "什",
              "么"
            ],
            "timestamps": [
              0.96,
              1.04,
              1.28,
              1.4,
              1.48,
              1.72,
              1.8,
              1.88,
              2.44,
              3.24,
              3.56,
              3.84,
              4.32,
              4.72,
              4.76
            ],
            "durations": null
          }
        }
      ]
    },
    {
      "pass": "zipformer",
      "numThreads": 2,
      "testWav": "1.wav",
      "coldStartMs": 5144.4874930000005,
      "elapsedMs": 368.59894600000007,
      "audioSeconds": 5.1,
      "rtf": 0.07227430313725493,
      "peakRssKiB": 329180,
      "results": [
        {
          "startSample": 0,
          "sampleCount": 81600,
          "fields": {
            "text": "这是第一种第二种叫呃与 ALWAYS ALWAYS什么",
            "tokens": [
              "这",
              "是",
              "第",
              "一",
              "种",
              "第",
              "二",
              "种",
              "叫",
              "呃",
              "与",
              " ALWAYS",
              " ALWAYS",
              "什",
              "么"
            ],
            "timestamps": [
              0.96,
              1.04,
              1.28,
              1.4,
              1.48,
              1.72,
              1.8,
              1.88,
              2.44,
              3.24,
              3.56,
              3.84,
              4.32,
              4.72,
              4.76
            ],
            "durations": null
          }
        }
      ]
    },
    {
      "pass": "sensevoice",
      "numThreads": 2,
      "testWav": "zh.wav",
      "coldStartMs": 3576.849115,
      "elapsedMs": 235.68148999999994,
      "audioSeconds": 5.592,
      "rtf": 0.0421461891988555,
      "peakRssKiB": 403084,
      "results": [
        {
          "startSample": 11936,
          "sampleCount": 70080,
          "fields": {
            "text": "派饭时间早上九点至下午五点",
            "tokens": [
              "派",
              "饭",
              "时",
              "间",
              "早",
              "上",
              "九",
              "点",
              "至",
              "下",
              "午",
              "五",
              "点"
            ],
            "timestamps": [
              0.06,
              0.24,
              0.54,
              0.72,
              1.14,
              1.38,
              1.8,
              2.1,
              2.52,
              3.12,
              3.48,
              3.78,
              4.02
            ],
            "durations": []
          }
        }
      ]
    }
  ],
  "errors": []
}
```
