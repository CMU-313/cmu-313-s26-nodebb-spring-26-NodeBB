'use strict';

const assert = require('assert');
const nconf = require('nconf');

const db = require('../mocks/databasemock');
const helpers = require('../helpers');

const user = require('../../src/user');
const groups = require('../../src/groups');
const categories = require('../../src/categories');
const topics = require('../../src/topics');
const privileges = require('../../src/privileges');
const apiTopics = require('../../src/api/topics');
const utils = require('../../src/utils');

describe('Topic Resolution', () => {
	let adminUid;
	let regularUid;
	let topicOwnerUid;
	let cid;
	let tid;

	before(async () => {
		adminUid = await user.create({ username: 'res_admin', password: '123456' });
		regularUid = await user.create({ username: 'res_regular', password: '123456' });
		topicOwnerUid = await user.create({ username: 'res_owner', password: '123456' });
		await groups.join('administrators', adminUid);

		({ cid } = await categories.create({
			name: 'Resolution Test Category',
			description: 'Category for testing topic resolution',
		}));

		const { topicData } = await topics.post({
			uid: topicOwnerUid,
			cid: cid,
			title: 'Resolution Test Topic',
			content: 'This is a test topic for resolution',
		});
		tid = topicData.tid;
	});

	describe('Resolving a topic', () => {
		it('should start as unresolved', async () => {
			const topicData = await topics.getTopicData(tid);
			assert.strictEqual(topicData.resolved, 0);
			assert.strictEqual(topicData.resolvedBy, 0);
			assert.strictEqual(topicData.resolvedAt, 0);
		});

		it('should allow topic owner to resolve', async () => {
			const result = await topics.tools.resolve(tid, topicOwnerUid);
			assert.strictEqual(result.resolved, 1);
			assert.strictEqual(result.resolvedBy, topicOwnerUid);
			assert(result.resolvedAt > 0);
		});

		it('should persist resolved state in database', async () => {
			const topicData = await topics.getTopicData(tid);
			assert.strictEqual(topicData.resolved, 1);
			assert.strictEqual(topicData.resolvedBy, topicOwnerUid);
			assert(topicData.resolvedAt > 0);
		});

		it('should add topic to resolved sorted sets', async () => {
			const isMember = await db.isSortedSetMember('topics:resolved', tid);
			assert(isMember);
			const isCidMember = await db.isSortedSetMember(`cid:${cid}:tids:resolved`, tid);
			assert(isCidMember);
		});
	});

	describe('Unresolving a topic', () => {
		it('should allow topic owner to unresolve', async () => {
			const result = await topics.tools.unresolve(tid, topicOwnerUid);
			assert.strictEqual(result.resolved, 0);
			assert.strictEqual(result.resolvedBy, 0);
			assert.strictEqual(result.resolvedAt, 0);
		});

		it('should persist unresolved state in database', async () => {
			const topicData = await topics.getTopicData(tid);
			assert.strictEqual(topicData.resolved, 0);
		});

		it('should remove topic from resolved sorted sets', async () => {
			const isMember = await db.isSortedSetMember('topics:resolved', tid);
			assert(!isMember);
			const isCidMember = await db.isSortedSetMember(`cid:${cid}:tids:resolved`, tid);
			assert(!isCidMember);
		});
	});

	describe('Permission checks', () => {
		it('should allow admin to resolve a topic', async () => {
			const result = await topics.tools.resolve(tid, adminUid);
			assert.strictEqual(result.resolved, 1);
			// unresolve for next test
			await topics.tools.unresolve(tid, adminUid);
		});

		it('should allow admin to unresolve a topic', async () => {
			await topics.tools.resolve(tid, topicOwnerUid);
			const result = await topics.tools.unresolve(tid, adminUid);
			assert.strictEqual(result.resolved, 0);
		});

		it('should NOT allow an unauthorized regular user to resolve', async () => {
			try {
				await topics.tools.resolve(tid, regularUid);
				assert(false, 'Should have thrown');
			} catch (err) {
				assert.strictEqual(err.message, '[[error:no-privileges]]');
			}
		});

		it('should NOT allow an unauthorized regular user to unresolve', async () => {
			await topics.tools.resolve(tid, topicOwnerUid);
			try {
				await topics.tools.unresolve(tid, regularUid);
				assert(false, 'Should have thrown');
			} catch (err) {
				assert.strictEqual(err.message, '[[error:no-privileges]]');
			}
			// clean up
			await topics.tools.unresolve(tid, topicOwnerUid);
		});

		it('should throw for non-existent topic', async () => {
			try {
				await topics.tools.resolve(999999, adminUid);
				assert(false, 'Should have thrown');
			} catch (err) {
				assert.strictEqual(err.message, '[[error:no-topic]]');
			}
		});
	});

	describe('Resolution metadata in topic responses', () => {
		it('should include resolution metadata after resolving', async () => {
			await topics.tools.resolve(tid, topicOwnerUid);
			const topicData = await apiTopics.get({ uid: adminUid }, { tid: tid });
			assert.strictEqual(topicData.resolved, 1);
			assert.strictEqual(topicData.resolvedBy, topicOwnerUid);
			assert(topicData.resolvedAt > 0);
		});

		it('should show cleared metadata after unresolving', async () => {
			await topics.tools.unresolve(tid, topicOwnerUid);
			const topicData = await apiTopics.get({ uid: adminUid }, { tid: tid });
			assert.strictEqual(topicData.resolved, 0);
			assert.strictEqual(topicData.resolvedBy, 0);
			assert.strictEqual(topicData.resolvedAt, 0);
		});
	});

	describe('API endpoints (resolve/unresolve)', () => {
		it('should resolve via API layer', async () => {
			await apiTopics.resolve({ uid: topicOwnerUid }, { tids: [tid] });
			const topicData = await topics.getTopicData(tid);
			assert.strictEqual(topicData.resolved, 1);
		});

		it('should unresolve via API layer', async () => {
			await apiTopics.unresolve({ uid: topicOwnerUid }, { tids: [tid] });
			const topicData = await topics.getTopicData(tid);
			assert.strictEqual(topicData.resolved, 0);
		});

		it('should reject resolve from unauthorized user via API', async () => {
			try {
				await apiTopics.resolve({ uid: regularUid }, { tids: [tid] });
				assert(false, 'Should have thrown');
			} catch (err) {
				assert.strictEqual(err.message, '[[error:no-privileges]]');
			}
		});
	});

	describe('Filtering topics by resolution status', () => {
		let resolvedTid;
		let unresolvedTid;
		let filterCid;

		before(async () => {
			({ cid: filterCid } = await categories.create({
				name: 'Filter Resolution Category',
				description: 'Category for testing resolution filtering',
			}));

			const result1 = await topics.post({
				uid: topicOwnerUid,
				cid: filterCid,
				title: 'Resolved Topic',
				content: 'This topic will be resolved',
			});
			resolvedTid = result1.topicData.tid;

			const result2 = await topics.post({
				uid: topicOwnerUid,
				cid: filterCid,
				title: 'Unresolved Topic',
				content: 'This topic stays unresolved',
			});
			unresolvedTid = result2.topicData.tid;

			await topics.tools.resolve(resolvedTid, topicOwnerUid);
		});

		it('should return only resolved topics when filter=resolved', async () => {
			const result = await categories.getCategoryTopics({
				uid: topicOwnerUid,
				cid: filterCid,
				start: 0,
				stop: 19,
				sort: 'recently_created',
				query: { filter: 'resolved' },
			});
			assert(result.topics.length > 0);
			result.topics.forEach((topic) => {
				assert.strictEqual(topic.resolved, 1);
			});
			const tids = result.topics.map(t => t.tid);
			assert(tids.includes(resolvedTid));
			assert(!tids.includes(unresolvedTid));
		});

		it('should return only unresolved topics when filter=unresolved', async () => {
			const result = await categories.getCategoryTopics({
				uid: topicOwnerUid,
				cid: filterCid,
				start: 0,
				stop: 19,
				sort: 'recently_created',
				query: { filter: 'unresolved' },
			});
			assert(result.topics.length > 0);
			result.topics.forEach((topic) => {
				assert.strictEqual(topic.resolved, 0);
			});
			const tids = result.topics.map(t => t.tid);
			assert(!tids.includes(resolvedTid));
			assert(tids.includes(unresolvedTid));
		});

		it('should return all topics when no filter is specified', async () => {
			const result = await categories.getCategoryTopics({
				uid: topicOwnerUid,
				cid: filterCid,
				start: 0,
				stop: 19,
				sort: 'recently_created',
				query: {},
			});
			const tids = result.topics.map(t => t.tid);
			assert(tids.includes(resolvedTid));
			assert(tids.includes(unresolvedTid));
		});
	});

	describe('HTTP endpoint integration', () => {
		let adminJar;

		before(async () => {
			const login = await helpers.loginUser('res_admin', '123456');
			adminJar = login.jar;
			// Make sure topic is unresolved for the test
			await topics.tools.unresolve(tid, adminUid).catch(() => {});
		});

		it('should resolve a topic via PUT /api/v3/topics/:tid/resolve', async () => {
			const { response } = await helpers.request('put', `/api/v3/topics/${tid}/resolve`, {
				jar: adminJar,
			});
			assert.strictEqual(response.statusCode, 200);
			const topicData = await topics.getTopicData(tid);
			assert.strictEqual(topicData.resolved, 1);
		});

		it('should unresolve a topic via PUT /api/v3/topics/:tid/unresolve', async () => {
			const { response } = await helpers.request('put', `/api/v3/topics/${tid}/unresolve`, {
				jar: adminJar,
			});
			assert.strictEqual(response.statusCode, 200);
			const topicData = await topics.getTopicData(tid);
			assert.strictEqual(topicData.resolved, 0);
		});

		it('should reject resolve for guest (not logged in)', async () => {
			const { response } = await helpers.request('put', `/api/v3/topics/${tid}/resolve`, {});
			assert([401, 403].includes(response.statusCode));
		});
	});
});
