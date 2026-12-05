export const searchFallback: Record<string, string> = {
  text_fallback_no_embedding_model: '尚未配置向量模型，本次使用文本检索。可以在模型设置中添加向量模型。',
  text_fallback_no_index: '所选资料尚未建立语义索引，本次使用文本检索。可通过资料旁的索引按钮开始处理。',
  text_fallback_embedding_error: '向量模型暂时无法连接，本次已使用文本检索。请检查模型服务后重试。',
  text_fallback_index_dimension_mismatch: '现有语义索引与当前模型不匹配，本次使用文本检索。请为资料重新建立索引。',
}
