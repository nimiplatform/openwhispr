// @ts-check

/** @param {NonNullable<import("@nimiplatform/sdk/ai").NimiAIConfigEffectiveSelection["resource"]>} resource */
function embeddingExecutionIdentity(resource) {
  switch (resource.oneofKind) {
    case "local": {
      const { loadoutRef, implementation, configuredFeatures } = resource.local;
      return ["local", loadoutRef, implementation, configuredFeatures];
    }
    case "cloud": {
      const { connector, target } = resource.cloud;
      const modelTarget = target.target;
      return [
        "cloud",
        connector.connectorRef,
        modelTarget.provider,
        modelTarget.modelId,
        modelTarget.wireDialect,
        modelTarget.providerBindingId ?? null,
      ];
    }
    case "external": {
      const { executor, target } = resource.external;
      return [
        "external",
        executor.executorRef,
        target.targetRef,
        target.contentSha256,
        target.modelName,
        target.embeddingDimensions,
        target.contextLength,
      ];
    }
  }
}

module.exports = { embeddingExecutionIdentity };
