# 开发路线图（只记待完成目标；完成 = 撤出本文件）

> 本文件位于 `roadmap.designDir` 指定的设计目录内（默认项目仓根下 `design/`，在仓内、框架目录之外，随项目 Git 管理同步）。
> 语法与工具契约见框架文档 `docs/roadmap-design.md`。
> `check-roadmap.mjs` 机检、`roadmap-status.mjs` 只读查询；任务状态一律由信箱推导，
> 本文件不记状态。
> 下方示例整体缩进书写 = **惰性内容**（解析器只认顶格锚定行，缩进示例不会被
> 当作真实事项）；录入真实事项时按示例格式**顶格**书写。

    ## 大事项：`initiative-id` 大事项标题

    ### 里程碑：`milestone-id` 里程碑标题

    - `item-id` 事项标题
      - 待澄清：问题文本（每条待澄清子行 = open_questions + 1；非空不得拆任务）
    - `another-item` 可直接拆分的事项

    ## 独立任务集

    - `standalone-item` 独立小项标题（任务书坐标：大事项/里程碑两行写「独立任务」）