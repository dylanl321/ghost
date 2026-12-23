import { UpdateItemCommand } from '@aws-sdk/client-dynamodb'
import { deleteItem, getItem, putItem, queryItems } from '../../utils/dynamodb'
import { getDynamoDBClient } from '../../lib/aws-client-factory'
import { getOAuthTableConfig } from '../config'

interface StoredArtifact {
  artifactId: string
  model: string
  payload: Record<string, any>
  grantId?: string
  userCode?: string
  uid?: string
  ttl?: number
}

export class DynamoOidcAdapter {
  constructor(private readonly model: string) {}

  private key(id: string) {
    return { artifactId: `${this.model}#${id}` }
  }

  async upsert(id: string, payload: Record<string, any>, expiresIn?: number): Promise<void> {
    const config = getOAuthTableConfig()
    const artifact: StoredArtifact = {
      ...this.key(id),
      model: this.model,
      payload,
      grantId: payload.grantId,
      userCode: payload.userCode,
      uid: payload.uid,
      ttl: expiresIn ? Math.floor(Date.now() / 1000) + expiresIn : undefined
    }
    await putItem(config.tableName, artifact, config.environment, config.accountId)
  }

  async find(id: string): Promise<Record<string, any> | undefined> {
    const config = getOAuthTableConfig()
    const artifact = await getItem(config.tableName, this.key(id), config.environment, config.accountId) as StoredArtifact | null
    if (!artifact || (artifact.ttl && artifact.ttl <= Math.floor(Date.now() / 1000))) return undefined
    return artifact.payload
  }

  async findByUserCode(userCode: string): Promise<Record<string, any> | undefined> {
    return this.findByIndex('UserCodeIndex', 'userCode', userCode)
  }

  async findByUid(uid: string): Promise<Record<string, any> | undefined> {
    return this.findByIndex('UidIndex', 'uid', uid)
  }

  private async findByIndex(indexName: string, field: string, value: string): Promise<Record<string, any> | undefined> {
    const config = getOAuthTableConfig()
    const result = await queryItems({
      tableName: config.tableName,
      indexName,
      queryExpression: '#field = :value',
      expressionAttributeNames: { '#field': field },
      expressionAttributeValues: { ':value': value },
      limit: 1
    }, config.environment, config.accountId)
    const artifact = result.items[0] as StoredArtifact | undefined
    return artifact?.payload
  }

  /**
   * Mark a code (or other single-use artifact) consumed. The write is
   * conditional so two token requests racing with the same authorization code
   * cannot both redeem it: the loser fails instead of minting a second token.
   */
  async consume(id: string): Promise<void> {
    const config = getOAuthTableConfig()
    const client = await getDynamoDBClient(config.environment, undefined, config.accountId)
    try {
      await client.send(new UpdateItemCommand({
        TableName: config.tableName,
        Key: { artifactId: { S: this.key(id).artifactId } },
        UpdateExpression: 'SET #payload.#consumed = :now',
        ConditionExpression: 'attribute_exists(#payload) AND attribute_not_exists(#payload.#consumed)',
        ExpressionAttributeNames: { '#payload': 'payload', '#consumed': 'consumed' },
        ExpressionAttributeValues: { ':now': { N: String(Math.floor(Date.now() / 1000)) } }
      }))
    } catch (error: any) {
      if (error?.name === 'ConditionalCheckFailedException') {
        throw new Error(`${this.model} ${id.slice(0, 6)}… was already consumed or no longer exists`, { cause: error })
      }
      throw error
    }
  }

  async destroy(id: string): Promise<void> {
    const config = getOAuthTableConfig()
    await deleteItem(config.tableName, this.key(id), config.environment, config.accountId)
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    const config = getOAuthTableConfig()
    let nextToken: string | undefined
    do {
      const result = await queryItems({
        tableName: config.tableName,
        indexName: 'GrantIdIndex',
        queryExpression: 'grantId = :grantId',
        expressionAttributeValues: { ':grantId': grantId },
        limit: 100,
        nextToken
      }, config.environment, config.accountId)
      await Promise.all(result.items.map((item: Record<string, any>) => deleteItem(config.tableName, { artifactId: item.artifactId }, config.environment, config.accountId)))
      nextToken = result.nextToken
    } while (nextToken)
  }
}
